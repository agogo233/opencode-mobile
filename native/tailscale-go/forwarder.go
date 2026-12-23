// Package mobiletsnet exposes an application-scoped TCP forwarder backed by
// Tailscale tsnet. It intentionally does not create a system VPN interface.
package mobiletsnet

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"

	"tailscale.com/tsnet"
)

const (
	defaultConnectTimeout = 60 * time.Second
	defaultDialTimeout    = 15 * time.Second
	// Keep the on-disk marker name stable so existing node identities can be reused.
	persistedLoginMarker = ".libtsnet-enrolled"
	// A first-time keyless enrollment waits for the user to open the approval
	// URL in the control server's web UI, which can take minutes.
	enrollmentConnectTimeout = 15 * time.Minute
	// A restart boots on the same state directory as the node it replaces, so
	// it first waits (bounded) for that node to finish tearing down.
	prevServerDrainTimeout = 30 * time.Second
)

// State is a stable snapshot suitable for exposing to Android bindings.
type State struct {
	Phase          string
	Hostname       string
	LocalAddresses []string
	ForwardCount   int
	LastError      string
	// LoginURL is the approval link for a pending keyless enrollment; empty
	// when no enrollment is in flight.
	LoginURL string
}

// Forward describes one loopback listener and its Tailscale destination.
type Forward struct {
	ID         string
	RemoteHost string
	RemotePort int
	LocalPort  int
}

type forward struct {
	Forward
	listener net.Listener
	cancel   context.CancelFunc
	done     chan struct{}
}

// Forwarder owns one tsnet server and zero or more loopback forwards.
type Forwarder struct {
	mu         sync.RWMutex
	forwardMu  sync.RWMutex
	server     *tsnet.Server
	authKey    string
	controlURL string
	hostname   string
	stateDir   string
	ephemeral  bool
	phase      string
	lastErr    string
	loginURL   string
	// localAddresses is the node's Tailscale IPs captured once the node is up,
	// so status reads never touch a live tsnet server. Guarded by mu.
	localAddresses []string
	// enrollCancel aborts an in-flight attempt's Up wait so Close can stop a
	// pending enrollment without touching the server's Start/Up critical
	// section. Guarded by mu.
	enrollCancel context.CancelFunc
	// serverDone is closed once the registered server is fully closed. A
	// restart waits on it before booting on the shared state directory.
	// Guarded by mu.
	serverDone chan struct{}
	forwards   map[string]*forward
	// socks is the single loopback SOCKS5 proxy backing the direct-connect
	// mode, where the app's HTTP stack reaches any tailnet target without
	// per-target forward plumbing. Guarded by forwardMu.
	socks *socksProxy
	// socksTargets is the direct-connect allowlist: only registered
	// "host:port" targets may be dialed through the proxy, so the exposure
	// matches the per-target relay mode. Guarded by forwardMu; it is config,
	// not node state, so it survives proxy restarts and node closes.
	socksTargets map[string]bool
}

// New returns an unconfigured forwarder.
func New() *Forwarder {
	return &Forwarder{
		phase:        "new",
		forwards:     make(map[string]*forward),
		socksTargets: make(map[string]bool),
	}
}

// Configure sets the tsnet credentials and persistent state directory.
// Configuration is rejected while the server is active. An empty authKey is
// allowed: tsnet then performs an interactive login and logs an approval URL
// (captured for the UI), or restores the previously enrolled identity.
func (f *Forwarder) Configure(authKey, hostname, stateDir string) error {
	authKey = strings.TrimSpace(authKey)
	hostname = strings.TrimSpace(hostname)
	stateDir = strings.TrimSpace(stateDir)
	if stateDir == "" {
		return errors.New("state directory is required")
	}
	stateDir = filepath.Clean(stateDir)
	if err := os.MkdirAll(stateDir, 0o700); err != nil {
		return fmt.Errorf("create state directory: %w", err)
	}

	f.mu.Lock()
	defer f.mu.Unlock()
	if f.server != nil {
		return errors.New("cannot configure an active forwarder")
	}
	f.authKey = authKey
	f.hostname = hostname
	f.stateDir = stateDir
	if f.forwards == nil {
		f.forwards = make(map[string]*forward)
	}
	f.phase = "configured"
	f.lastErr = ""
	f.localAddresses = nil
	return nil
}

// ConfigureControl behaves like Configure and additionally points the node at
// a custom control-plane server, for example a self-hosted Headscale. An
// empty controlURL keeps the default Tailscale coordination server.
func (f *Forwarder) ConfigureControl(authKey, controlURL, hostname, stateDir string) error {
	controlURL = strings.TrimSpace(controlURL)
	if controlURL != "" && !strings.HasPrefix(controlURL, "http://") && !strings.HasPrefix(controlURL, "https://") {
		return errors.New("control URL must start with http:// or https://")
	}
	if err := f.Configure(authKey, hostname, stateDir); err != nil {
		return err
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.server != nil {
		return errors.New("cannot configure an active forwarder")
	}
	f.controlURL = controlURL
	return nil
}

// SetEphemeral marks the node as ephemeral: it deregisters from the tailnet
// shortly after going offline instead of persisting as a device. Must be
// called before Connect. Keep this off for keyless enrollments — an expired
// ephemeral node has to re-approve on every start.
func (f *Forwarder) SetEphemeral(enabled bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.ephemeral = enabled
}

// Connect starts tsnet and waits for it to become usable. It blocks the
// calling thread until the node is connected or the attempt fails. A
// first-time keyless enrollment gets a long window: the user must open the
// approval URL (captured by logf) in the control server's web UI, which can
// take minutes.
func (f *Forwarder) Connect() (err error) {
	var server *tsnet.Server
	var done chan struct{}
	defer func() {
		if recovered := recover(); recovered != nil {
			wrapped := fmt.Errorf("connect tsnet panic: %v", recovered)
			// Best-effort cleanup. Note: a panic while holding f.mu would
			// deadlock here — the locked sections only do field assignments,
			// so this is treated as a theoretical case.
			if server != nil {
				err = f.failInFlight(server, done, wrapped)
			} else {
				f.setError(wrapped)
				err = f.redactErr(wrapped)
			}
		}
	}()
	f.mu.Lock()
	if f.server == nil && f.phase == "closed" {
		// A Close() went through and nothing re-configured the forwarder
		// yet. Refuse to bring the node back up so a late enrollment
		// thread (or any stray connect) cannot revive it behind the
		// user's back. A legitimate restart always runs Configure first,
		// which flips the phase out of "closed".
		f.mu.Unlock()
		return errors.New("forwarder is closed")
	}
	if f.server != nil {
		// Idempotent re-entry. A connected node reports healthy; an in-flight
		// connect/enrollment attempt keeps its phase so status polling can
		// observe the progress and the captured login URL.
		if f.phase == "connected" {
			f.phase = "connected"
			f.lastErr = ""
		}
		f.mu.Unlock()
		return nil
	}
	// An empty auth key is valid: tsnet performs an interactive login and
	// prints an approval URL, or restores the persisted node identity from Dir.
	if f.stateDir == "" {
		f.mu.Unlock()
		return errors.New("forwarder is not configured")
	}
	timeout := defaultConnectTimeout
	// An ephemeral node does not survive going offline, so a persisted marker
	// says nothing about the current enrollment: always allow the long window.
	if f.authKey == "" && (f.ephemeral || !f.HasPersistedLogin(f.stateDir)) {
		timeout = enrollmentConnectTimeout
	}
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	server = &tsnet.Server{
		AuthKey:    f.authKey,
		ControlURL: f.controlURL,
		Hostname:   f.hostname,
		Dir:        f.stateDir,
		Ephemeral:  f.ephemeral,
		Logf:       f.logf,
		UserLogf:   f.logf,
	}
	done = make(chan struct{})
	prevDone := f.serverDone
	// Register the in-flight server right away so a concurrent Close() can
	// abort a pending enrollment. Close only cancels; this goroutine owns the
	// server's Start/Up section and tears the server down itself.
	f.server = server
	f.serverDone = done
	f.enrollCancel = cancel
	f.phase = "connecting"
	f.lastErr = ""
	f.loginURL = ""
	f.localAddresses = nil
	f.mu.Unlock()

	// The previous node (if any) is still releasing the shared state
	// directory; do not boot a second node on it.
	f.waitServerDrained(prevDone)

	// A Close() may have landed while this attempt waited out the drain; do
	// not boot a node the user already stopped.
	f.mu.RLock()
	aborted := f.server != server
	f.mu.RUnlock()
	if aborted {
		return f.failInFlight(server, done, errors.New("forwarder closed during connect"))
	}

	if err := applyAndroidDirs(f.stateDir); err != nil {
		return f.failInFlight(server, done, err)
	}

	if err := server.Start(); err != nil {
		return f.failInFlight(server, done, fmt.Errorf("start tsnet: %w", err))
	}
	if _, err := server.Up(ctx); err != nil {
		return f.failInFlight(server, done, fmt.Errorf("bring tsnet up: %w", err))
	}
	if err := os.WriteFile(filepath.Join(f.stateDir, persistedLoginMarker), nil, 0o600); err != nil {
		return f.failInFlight(server, done, fmt.Errorf("persist tsnet enrollment marker: %w", err))
	}

	// Safe here: the node is up and only this goroutine owns the server. A
	// concurrent Close() sees phase "connecting" and delegates teardown.
	ip4, ip6 := server.TailscaleIPs()
	addresses := make([]string, 0, 2)
	if ip4.IsValid() {
		addresses = append(addresses, ip4.String())
	}
	if ip6.IsValid() {
		addresses = append(addresses, ip6.String())
	}

	f.mu.Lock()
	if f.server != server {
		// A concurrent Close() replaced this attempt while the node was
		// coming up: report the abort instead of a misleading success.
		f.mu.Unlock()
		return f.failInFlight(server, done, errors.New("forwarder closed during connect"))
	}
	f.phase = "connected"
	f.lastErr = ""
	f.loginURL = ""
	f.localAddresses = addresses
	f.enrollCancel = nil
	f.mu.Unlock()
	return nil
}

// waitServerDrained blocks until the given server finished closing, bounded by
// prevServerDrainTimeout so a stuck teardown cannot block a restart forever.
func (f *Forwarder) waitServerDrained(done chan struct{}) {
	if done == nil {
		return
	}
	timer := time.NewTimer(prevServerDrainTimeout)
	defer timer.Stop()
	select {
	case <-done:
	case <-timer.C:
		log.Printf("tsnet: previous node did not drain within %s; starting anyway", prevServerDrainTimeout)
	}
}

// failInFlight tears down a connect attempt that did not reach the connected
// phase. The forwarder state is only touched when this attempt is still the
// registered one; a concurrent Close() wins and its outcome is preserved.
func (f *Forwarder) failInFlight(server *tsnet.Server, done chan struct{}, wrapped error) error {
	_ = server.Close()
	if done != nil {
		close(done)
	}
	f.mu.Lock()
	if f.server == server {
		f.server = nil
		f.serverDone = nil
		f.enrollCancel = nil
		f.phase = "error"
		f.lastErr = f.redactLocked(wrapped.Error())
		f.loginURL = ""
		f.localAddresses = nil
	}
	f.mu.Unlock()
	return f.redactErr(wrapped)
}

// applyAndroidDirs points the Go runtime's well-known locations at the
// app-private tsnet state directory. Android lacks the Unix cache/temp
// locations that Tailscale's log policy discovers, and some ROMs additionally
// expect HOME and TMPDIR to be writable before any Tailscale call is made.
func applyAndroidDirs(stateDir string) error {
	for key, val := range map[string]string{
		"TS_LOGS_DIR": stateDir,
		"TMPDIR":      stateDir,
		"HOME":        stateDir,
	} {
		if err := os.Setenv(key, val); err != nil {
			return fmt.Errorf("set %s: %w", key, err)
		}
	}
	return nil
}

// HasPersistedLogin reports whether a previous Connect completed successfully
// for the supplied state directory.
func (f *Forwarder) HasPersistedLogin(stateDir string) bool {
	stateDir = strings.TrimSpace(stateDir)
	if stateDir == "" {
		return false
	}
	info, err := os.Stat(filepath.Join(filepath.Clean(stateDir), persistedLoginMarker))
	return err == nil && !info.IsDir()
}

// StartForward binds a loopback listener. A localPort of zero selects an
// available ephemeral port. The returned Forward contains the chosen port.
func (f *Forwarder) StartForward(remoteHost string, remotePort, localPort int) (ret Forward, err error) {
	defer func() {
		if recovered := recover(); recovered != nil {
			err = fmt.Errorf("start forward panic: %v", recovered)
			f.setLastErr(err)
		}
	}()
	remoteHost = strings.TrimSpace(remoteHost)
	if remoteHost == "" {
		return Forward{}, errors.New("remote host is required")
	}
	if remotePort < 1 || remotePort > 65535 {
		return Forward{}, fmt.Errorf("invalid remote port %d", remotePort)
	}
	if localPort < 0 || localPort > 65535 {
		return Forward{}, fmt.Errorf("invalid local port %d", localPort)
	}

	// Hold f.mu across the liveness check, listener creation, and map insert so
	// a concurrent Close cannot slip in between and leak the listener.
	f.mu.Lock()
	server := f.server
	// The in-flight server is registered during connect/enrollment; only a
	// fully connected node may serve forwards.
	if server == nil || f.phase != "connected" {
		f.mu.Unlock()
		return Forward{}, errors.New("tsnet is not connected")
	}
	listener, err := net.Listen("tcp", net.JoinHostPort("127.0.0.1", fmt.Sprint(localPort)))
	if err != nil {
		f.mu.Unlock()
		return Forward{}, fmt.Errorf("listen on local port %d: %w", localPort, err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	result := Forward{
		ID:         net.JoinHostPort(remoteHost, fmt.Sprint(remotePort)) + "->" + listener.Addr().String(),
		RemoteHost: remoteHost,
		RemotePort: remotePort,
		LocalPort:  listener.Addr().(*net.TCPAddr).Port,
	}
	item := &forward{Forward: result, listener: listener, cancel: cancel, done: make(chan struct{})}
	f.forwardMu.Lock()
	retired := f.forwards[result.ID]
	f.forwards[result.ID] = item
	f.forwardMu.Unlock()
	f.mu.Unlock()

	// Same-ID replacement (an explicit local port rebound while the previous
	// entry was still winding down): retire the old pipe so no listener or
	// accept loop survives outside the map. The conditional delete in
	// acceptLoop keeps the exiting loop from removing the new entry.
	if retired != nil {
		retired.cancel()
		_ = retired.listener.Close()
		<-retired.done
	}

	go f.acceptLoop(ctx, server, item)
	return result, nil
}

// StartForwardID is the gomobile-friendly form of StartForward. It returns a
// string ID; use GetForwardLocalPort to retrieve the selected local port.
func (f *Forwarder) StartForwardID(remoteHost string, remotePort, localPort int) (string, error) {
	item, err := f.StartForward(remoteHost, remotePort, localPort)
	if err != nil {
		return "", err
	}
	return item.ID, nil
}

// GetForwardLocalPort returns the local port assigned to a forward ID.
func (f *Forwarder) GetForwardLocalPort(id string) int {
	f.forwardMu.RLock()
	defer f.forwardMu.RUnlock()
	if item, ok := f.forwards[id]; ok {
		return item.LocalPort
	}
	return 0
}

func (f *Forwarder) acceptLoop(ctx context.Context, server *tsnet.Server, item *forward) {
	defer func() {
		if recovered := recover(); recovered != nil {
			f.setLastErr(fmt.Errorf("forward accept panic: %v", recovered))
		}
	}()
	defer close(item.done)
	defer func() {
		_ = item.listener.Close()
		f.forwardMu.Lock()
		// A same-ID replacement may already have installed a new pipe under
		// this ID while this loop was exiting; only remove our own entry.
		if f.forwards[item.ID] == item {
			delete(f.forwards, item.ID)
		}
		f.forwardMu.Unlock()
	}()

	const minBackoff = 100 * time.Millisecond
	const maxBackoff = time.Second
	backoff := minBackoff
	logged := false
	for {
		localConn, err := item.listener.Accept()
		if err != nil {
			select {
			case <-ctx.Done():
				return
			default:
			}
			// A closed listener means the forward was stopped on purpose.
			if errors.Is(err, net.ErrClosed) {
				return
			}
			// Transient accept failures (fd exhaustion and friends) must not
			// kill the forward: the app would keep dialing a loopback port
			// nothing serves, with no way to notice or recover. Back off and
			// retry until the forward is stopped or the context is cancelled.
			if !logged {
				f.setLastErr(fmt.Errorf("accept forward %s: %w", item.ID, err))
				logged = true
			}
			timer := time.NewTimer(backoff)
			select {
			case <-ctx.Done():
				timer.Stop()
				return
			case <-timer.C:
			}
			backoff *= 2
			if backoff > maxBackoff {
				backoff = maxBackoff
			}
			continue
		}
		logged = false
		backoff = minBackoff
		go f.proxy(ctx, server, item, localConn)
	}
}

func (f *Forwarder) proxy(parent context.Context, server *tsnet.Server, item *forward, local net.Conn) {
	defer func() {
		if recovered := recover(); recovered != nil {
			f.setLastErr(fmt.Errorf("forward proxy panic: %v", recovered))
		}
	}()
	defer local.Close()
	ctx, cancel := context.WithTimeout(parent, defaultDialTimeout)
	defer cancel()
	remote, err := server.Dial(ctx, "tcp", net.JoinHostPort(item.RemoteHost, fmt.Sprint(item.RemotePort)))
	if err != nil {
		f.setLastErr(fmt.Errorf("dial %s:%d: %w", item.RemoteHost, item.RemotePort, err))
		return
	}
	defer remote.Close()

	copyDone := make(chan struct{}, 2)
	go func() { _, _ = io.Copy(remote, local); copyDone <- struct{}{} }()
	go func() { _, _ = io.Copy(local, remote); copyDone <- struct{}{} }()
	<-copyDone
}

// StopForward closes one listener and waits for its accept loop to exit.
func (f *Forwarder) StopForward(id string) error {
	f.forwardMu.RLock()
	item, ok := f.forwards[id]
	f.forwardMu.RUnlock()
	if !ok {
		return nil
	}
	item.cancel()
	_ = item.listener.Close()
	<-item.done
	return nil
}

// StopAll closes all active loopback forwards.
func (f *Forwarder) StopAll() {
	f.forwardMu.RLock()
	ids := make([]string, 0, len(f.forwards))
	for id := range f.forwards {
		ids = append(ids, id)
	}
	f.forwardMu.RUnlock()
	for _, id := range ids {
		_ = f.StopForward(id)
	}
}

// Status returns a copy of the current forwarder state. It never touches the
// live tsnet server: addresses are cached at connect time, so a poll during
// startup, teardown, or a close cannot race the backend's initialization.
func (f *Forwarder) Status() State {
	f.mu.RLock()
	f.forwardMu.RLock()
	forwardCount := len(f.forwards)
	f.forwardMu.RUnlock()
	state := State{
		Phase:        f.phase,
		Hostname:     f.hostname,
		ForwardCount: forwardCount,
		LastError:    f.lastErr,
		LoginURL:     f.loginURL,
	}
	if len(f.localAddresses) > 0 {
		state.LocalAddresses = append([]string(nil), f.localAddresses...)
	}
	f.mu.RUnlock()
	return state
}

// GetPhase returns the current lifecycle phase.
func (f *Forwarder) GetPhase() string { return f.Status().Phase }

// GetHostname returns the configured tsnet hostname.
func (f *Forwarder) GetHostname() string { return f.Status().Hostname }

// GetForwardCount returns the number of active loopback forwards.
func (f *Forwarder) GetForwardCount() int { return f.Status().ForwardCount }

// GetLastError returns the last connection or forwarding error.
func (f *Forwarder) GetLastError() string { return f.Status().LastError }

// GetLoginURL returns the approval URL for a pending keyless enrollment, or
// an empty string when no enrollment is in flight.
func (f *Forwarder) GetLoginURL() string { return f.Status().LoginURL }

// GetTailscaleIPv4 returns the first assigned Tailscale IPv4 address.
func (f *Forwarder) GetTailscaleIPv4() string {
	addresses := f.Status().LocalAddresses
	for _, address := range addresses {
		if strings.Contains(address, ".") {
			return address
		}
	}
	return ""
}

// GetTailscaleIPv6 returns the first assigned Tailscale IPv6 address.
func (f *Forwarder) GetTailscaleIPv6() string {
	addresses := f.Status().LocalAddresses
	for _, address := range addresses {
		if strings.Contains(address, ":") {
			return address
		}
	}
	return ""
}

// Forget removes the node identity and tsnet state from disk so the next
// start performs a fresh enrollment. It closes the node first and waits
// (bounded) for any in-flight connect to finish tearing down before removing
// the state directory, so the removal cannot race the backend's own writes.
// The configured control URL and hostname are kept: a reset forgets the
// device, not the server the user is pointing at.
func (f *Forwarder) Forget() error {
	f.mu.Lock()
	server := f.server
	phase := f.phase
	cancel := f.enrollCancel
	done := f.serverDone
	stateDir := f.stateDir
	f.server = nil
	f.enrollCancel = nil
	f.phase = "closed"
	f.loginURL = ""
	f.localAddresses = nil
	f.authKey = ""
	f.mu.Unlock()
	f.StopSocks5()
	f.StopAll()
	if cancel != nil {
		cancel()
	}
	if server != nil && phase != "connecting" {
		_ = server.Close()
		if done != nil {
			close(done)
		}
	}
	if done != nil && phase == "connecting" {
		// The connect goroutine owns the teardown; wait for it (bounded).
		timer := time.NewTimer(prevServerDrainTimeout)
		defer timer.Stop()
		select {
		case <-done:
		case <-timer.C:
			return errors.New("node did not finish shutting down in time")
		}
	}
	if stateDir == "" {
		return nil
	}
	// The marker is the enrollment sentinel; remove it first, then the dir.
	_ = os.Remove(filepath.Join(stateDir, persistedLoginMarker))
	if err := os.RemoveAll(stateDir); err != nil {
		return fmt.Errorf("remove state directory: %w", err)
	}
	return nil
}

// ClearAuthKey removes the configured auth key from memory so an explicitly
// stopped node does not retain identity material. It is a no-op while a
// connect/enrollment attempt is still in flight: that attempt owns the secret
// until it settles (its own error path redacts with it), and a subsequent
// Configure overwrites it anyway.
func (f *Forwarder) ClearAuthKey() {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.server != nil || f.phase == "connecting" {
		return
	}
	f.authKey = ""
}

// Close stops all forwards and the loopback SOCKS5 proxy and closes the tsnet
// server. It is idempotent. An in-flight connect attempt is not closed here:
// Close aborts its Up wait and the owning connect goroutine tears the server
// down itself, so Close never enters tsnet's Start/Up critical section.
func (f *Forwarder) Close() {
	// Mark closed BEFORE stopping listeners: StartForward/StartSocks5 hold
	// f.mu across their phase check and listener install, so once the phase
	// flips, no new listener can slip in after the stops below have run
	// (the old order leaked exactly such a listener).
	f.mu.Lock()
	server := f.server
	phase := f.phase
	cancel := f.enrollCancel
	done := f.serverDone
	f.server = nil
	f.enrollCancel = nil
	f.phase = "closed"
	f.loginURL = ""
	f.localAddresses = nil
	f.mu.Unlock()
	f.StopSocks5()
	f.StopAll()
	if cancel != nil {
		cancel()
	}
	if server != nil && phase != "connecting" {
		_ = server.Close()
		if done != nil {
			close(done)
		}
	}
}

func (f *Forwarder) setError(err error) {
	// Node-level failure: the tsnet server itself is unusable.
	f.mu.Lock()
	f.lastErr = f.redactLocked(err.Error())
	f.phase = "error"
	f.mu.Unlock()
}

// redactErr returns a copy of err's message with the auth key stripped, safe
// to hand across the binding boundary into UI-visible error text.
func (f *Forwarder) redactErr(err error) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	return errors.New(f.redactLocked(err.Error()))
}

// setLastErr records a forward-level failure (one loopback pipe or one dial)
// without touching the node lifecycle phase: the tailnet node is still up, so
// a single unreachable target must not make the UI restart the whole node.
func (f *Forwarder) setLastErr(err error) {
	f.mu.Lock()
	f.lastErr = f.redactLocked(err.Error())
	f.mu.Unlock()
}

// redactLocked strips the auth key from a message. Callers must hold f.mu.
func (f *Forwarder) redactLocked(msg string) string {
	if f.authKey != "" {
		msg = strings.ReplaceAll(msg, f.authKey, "[redacted]")
	}
	return msg
}

// loginURLPattern matches URLs in tsnet log lines loosely: the enrollment URL
// format differs between control servers (login.tailscale.com/a/… vs a
// self-hosted Headscale).
var loginURLPattern = regexp.MustCompile(`https?://[^\s"'<>]+`)

// logf routes tsnet's own logs through the standard logger while keeping the
// auth key out of anything that could end up in logcat or the state dir. The
// message is rendered first and redacted as a whole, so a key embedded in a
// non-string argument (e.g. an error value) is covered too.
func (f *Forwarder) logf(format string, args ...any) {
	f.mu.RLock()
	secret := f.authKey
	f.mu.RUnlock()
	msg := format
	if len(args) > 0 {
		msg = fmt.Sprintf(format, args...)
	}
	if secret != "" {
		msg = strings.ReplaceAll(msg, secret, "[redacted]")
	}
	f.captureLoginURL(msg)
	log.Printf("tsnet: %s", msg)
}

// captureLoginURL remembers the approval URL that tsnet prints while a keyless
// first-time enrollment is pending, so the UI can surface it. The URL is not a
// secret (it is meant to be opened in a browser) and never contains the auth
// key, so it is safe to show.
func (f *Forwarder) captureLoginURL(msg string) {
	lower := strings.ToLower(msg)
	if !strings.Contains(lower, "/a/") &&
		!strings.Contains(lower, "authentic") &&
		!strings.Contains(lower, "register") {
		return
	}
	url := loginURLPattern.FindString(msg)
	if url == "" {
		return
	}
	url = strings.TrimRight(url, ".,;:)")
	f.mu.Lock()
	// Only remember it while an enrollment is in flight; afterwards the URL is
	// stale and the field is cleared anyway.
	if f.phase == "connecting" {
		f.loginURL = url
	}
	f.mu.Unlock()
}
