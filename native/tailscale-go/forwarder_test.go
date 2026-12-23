package mobiletsnet

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"tailscale.com/tsnet"
)

func TestNewState(t *testing.T) {
	f := New()
	state := f.Status()
	if state.Phase != "new" {
		t.Fatalf("phase = %q, want new", state.Phase)
	}
	if state.ForwardCount != 0 {
		t.Fatalf("forward count = %d, want 0", state.ForwardCount)
	}
}

func TestConfigureAllowsEmptyAuthKey(t *testing.T) {
	f := New()
	if err := f.Configure("", "android", t.TempDir()); err != nil {
		t.Fatalf("Configure() error = %v", err)
	}
	if err := f.Configure("tskey-auth-test", "android", ""); err == nil {
		t.Fatal("Configure accepted an empty state directory")
	}
}

func TestClearAuthKey(t *testing.T) {
	f := New()
	secret := "tskey-auth-secret"
	if err := f.Configure(secret, "android", t.TempDir()); err != nil {
		t.Fatalf("Configure() error = %v", err)
	}
	// Configured and idle: the key is redacted.
	if got := f.redactLocked("boom "+secret+" bang"); got != "boom [redacted] bang" {
		t.Fatalf("redactLocked before clear = %q, want redacted", got)
	}
	f.ClearAuthKey()
	if got := f.redactLocked("boom " + secret + " bang"); got != "boom "+secret+" bang" {
		t.Fatalf("redactLocked after clear = %q, want unredacted (key gone)", got)
	}
}

func TestClearAuthKeyNoOpWhileConnecting(t *testing.T) {
	f := New()
	secret := "tskey-auth-secret"
	if err := f.Configure(secret, "android", t.TempDir()); err != nil {
		t.Fatalf("Configure() error = %v", err)
	}
	f.mu.Lock()
	f.server = &tsnet.Server{}
	f.phase = "connecting"
	f.mu.Unlock()
	// In-flight attempt keeps the key for its own error redaction.
	f.ClearAuthKey()
	f.mu.Lock()
	cleared := f.authKey == ""
	f.mu.Unlock()
	if cleared {
		t.Fatal("ClearAuthKey cleared the key during an in-flight connect")
	}
	if got := f.redactLocked("boom " + secret + " bang"); got != "boom [redacted] bang" {
		t.Fatalf("redactLocked during connecting = %q, want redacted", got)
	}
}

func TestForgetRemovesStateDir(t *testing.T) {
	dir := t.TempDir()
	f := New()
	if err := f.Configure("", "android", dir); err != nil {
		t.Fatalf("Configure() error = %v", err)
	}
	if err := os.WriteFile(filepath.Join(dir, persistedLoginMarker), nil, 0o600); err != nil {
		t.Fatalf("write marker: %v", err)
	}
	if err := os.WriteFile(filepath.Join(dir, "tailscaled.state"), nil, 0o600); err != nil {
		t.Fatalf("write state: %v", err)
	}
	if err := f.Forget(); err != nil {
		t.Fatalf("Forget() error = %v", err)
	}
	if _, err := os.Stat(dir); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("state dir still exists after Forget: %v", err)
	}
	if got := f.GetPhase(); got != "closed" {
		t.Fatalf("phase after Forget = %q, want closed", got)
	}
}

func TestForgetRefusesWhileConnectingDrain(t *testing.T) {
	dir := t.TempDir()
	f := New()
	if err := f.Configure("tskey-auth-secret", "android", dir); err != nil {
		t.Fatalf("Configure() error = %v", err)
	}
	done := make(chan struct{})
	f.mu.Lock()
	f.server = &tsnet.Server{}
	f.phase = "connecting"
	f.serverDone = done
	f.mu.Unlock()
	// The drain wait would block for prevServerDrainTimeout; close the done
	// channel from another goroutine as the connect teardown would.
	go func() { close(done) }()
	if err := f.Forget(); err != nil {
		t.Fatalf("Forget() error = %v", err)
	}
	if _, err := os.Stat(dir); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("state dir still exists after Forget: %v", err)
	}
}

func TestCaptureLoginURL(t *testing.T) {
	f := New()
	f.mu.Lock()
	f.phase = "connecting"
	f.mu.Unlock()

	f.logf("To authenticate, visit https://headscale.example.com/a/Ab12Cd34.")
	if got := f.GetLoginURL(); got != "https://headscale.example.com/a/Ab12Cd34" {
		t.Fatalf("login URL = %q, want the enrollment link", got)
	}
	if got := f.Status().LoginURL; got != f.GetLoginURL() {
		t.Fatalf("Status().LoginURL = %q, want %q", got, f.GetLoginURL())
	}

	// Unrelated log lines must not touch the captured URL.
	f.logf("control: https://controlplane.tailscale.com")
	if got := f.GetLoginURL(); got != "https://headscale.example.com/a/Ab12Cd34" {
		t.Fatalf("login URL = %q after unrelated log line", got)
	}

	// Once connected the URL is cleared and stays empty.
	f.mu.Lock()
	f.phase = "connected"
	f.loginURL = ""
	f.mu.Unlock()
	f.logf("To authenticate, visit https://headscale.example.com/a/Ab12Cd34.")
	if got := f.GetLoginURL(); got != "" {
		t.Fatalf("login URL = %q after connect, want empty", got)
	}
}

func TestConfigureAllowsExistingStateWithoutAuthKey(t *testing.T) {
	stateDir := t.TempDir()
	if err := os.WriteFile(filepath.Join(stateDir, persistedLoginMarker), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	f := New()
	if err := f.Configure("", "android", stateDir); err != nil {
		t.Fatalf("Configure() error = %v", err)
	}
}

func TestHasPersistedLogin(t *testing.T) {
	f := New()
	stateDir := t.TempDir()
	if f.HasPersistedLogin(stateDir) {
		t.Fatal("empty state directory reported a persisted login")
	}
	if err := os.WriteFile(filepath.Join(stateDir, persistedLoginMarker), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if !f.HasPersistedLogin(stateDir) {
		t.Fatal("persisted login marker was not detected")
	}
}

func TestConfigurePersistsNormalizedState(t *testing.T) {
	f := New()
	stateDir := filepath.Join(t.TempDir(), "nested", "tsnet")
	if err := f.Configure(" tskey-auth-test ", " android ", stateDir); err != nil {
		t.Fatalf("Configure() error = %v", err)
	}
	state := f.Status()
	if state.Phase != "configured" {
		t.Fatalf("phase = %q, want configured", state.Phase)
	}
	if state.Hostname != "android" {
		t.Fatalf("hostname = %q, want android", state.Hostname)
	}
	if f.stateDir != filepath.Clean(stateDir) {
		t.Fatalf("state dir = %q, want %q", f.stateDir, filepath.Clean(stateDir))
	}
}

func TestConnectAfterCloseIsRefused(t *testing.T) {
	f := New()
	if err := f.Configure("tskey-auth-test", "android", t.TempDir()); err != nil {
		t.Fatalf("Configure() error = %v", err)
	}
	f.Close()
	if err := f.Connect(); err == nil {
		t.Fatal("Connect() after Close() succeeded, want an error")
	}
	if got := f.Status().Phase; got != "closed" {
		t.Fatalf("phase = %q after refused connect, want closed", got)
	}
}

func TestRestartAfterCloseLeavesClosedPhase(t *testing.T) {
	f := New()
	if err := f.Configure("tskey-auth-test", "android", t.TempDir()); err != nil {
		t.Fatalf("Configure() error = %v", err)
	}
	f.Close()
	// A legitimate restart re-configures before connecting; the refused
	// state must not stick, otherwise stop/start would never work.
	if err := f.Configure("tskey-auth-test", "android", t.TempDir()); err != nil {
		t.Fatalf("re-Configure() error = %v", err)
	}
	if got := f.Status().Phase; got == "closed" {
		t.Fatal("phase still closed after re-Configure, restart would be refused")
	}
}

func TestStartForwardValidation(t *testing.T) {
	f := New()
	cases := []struct {
		name       string
		host       string
		remotePort int
		localPort  int
	}{
		{name: "blank host", host: " ", remotePort: 5555},
		{name: "bad remote port", host: "100.64.0.1", remotePort: 0},
		{name: "bad local port", host: "100.64.0.1", remotePort: 5555, localPort: 65536},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := f.StartForward(tc.host, tc.remotePort, tc.localPort); err == nil {
				t.Fatal("StartForward accepted invalid input")
			}
		})
	}
}

// A same-ID entry that is still registered while its accept loop has already
// exited (the replacement race window) must be retired by the next
// StartForward, not orphaned outside the map.
func TestStartForwardRetiresReplacedSameID(t *testing.T) {
	f := New()
	// Stop the replacement forward when the test ends; Close is overkill here
	// (the fake server never started) and StopAll reclaims the listener.
	t.Cleanup(f.StopAll)
	f.mu.Lock()
	f.server = &tsnet.Server{}
	f.phase = "connected"
	f.mu.Unlock()

	const localPort = 45971
	first, err := f.StartForward("100.64.0.1", 4096, localPort)
	if err != nil {
		t.Fatalf("StartForward() error = %v", err)
	}
	f.forwardMu.RLock()
	retired := f.forwards[first.ID]
	f.forwardMu.RUnlock()
	if retired == nil {
		t.Fatal("forward was not registered")
	}
	if err := f.StopForward(first.ID); err != nil {
		t.Fatalf("StopForward() error = %v", err)
	}
	select {
	case <-retired.done:
	default:
		t.Fatal("retired forward loop did not exit")
	}
	// Re-insert the retired entry to simulate the race window.
	f.forwardMu.Lock()
	f.forwards[first.ID] = retired
	f.forwardMu.Unlock()

	second, err := f.StartForward("100.64.0.1", 4096, localPort)
	if err != nil {
		t.Fatalf("replacement StartForward() error = %v", err)
	}
	if second.ID != first.ID {
		t.Fatalf("replacement ID = %q, want %q", second.ID, first.ID)
	}
	f.forwardMu.RLock()
	_, retiredStillThere := f.forwards[first.ID]
	count := len(f.forwards)
	entry := f.forwards[first.ID]
	f.forwardMu.RUnlock()
	if count != 1 {
		t.Fatalf("forward count = %d, want 1", count)
	}
	if !retiredStillThere || entry == retired {
		t.Fatal("retired entry was not replaced by the new pipe")
	}
	if got := f.GetForwardLocalPort(first.ID); got != localPort {
		t.Fatalf("local port = %d, want %d", got, localPort)
	}
}

func TestCloseIsIdempotent(t *testing.T) {
	f := New()
	f.Close()
	f.Close()
	if got := f.Status().Phase; got != "closed" {
		t.Fatalf("phase = %q, want closed", got)
	}
}

// Close must not leak a listener installed by a concurrent start. The old
// order (stop listeners, then mark closed under f.mu) let a start that won
// the lock race install a listener after the stops had already run.
func TestCloseRacingStartsLeavesNoListener(t *testing.T) {
	// Deterministic half: listeners installed before Close are stopped by it.
	f := New()
	f.mu.Lock()
	f.server = &tsnet.Server{}
	f.phase = "connected"
	f.mu.Unlock()
	if _, err := f.StartSocks5(0); err != nil {
		t.Fatalf("StartSocks5() error = %v", err)
	}
	if _, err := f.StartForward("100.64.0.1", 4096, 0); err != nil {
		t.Fatalf("StartForward() error = %v", err)
	}
	f.Close()
	f.forwardMu.RLock()
	socks, count := f.socks, len(f.forwards)
	f.forwardMu.RUnlock()
	if socks != nil || count != 0 {
		t.Fatalf("Close after starts leaked listeners: socks=%v forwards=%d, want none", socks != nil, count)
	}

	// Raced half: starts are spawned first so they usually install (or are
	// refused) around the Close, exercising both interleavings.
	for range 100 {
		f := New()
		f.mu.Lock()
		f.server = &tsnet.Server{}
		f.phase = "connected"
		f.mu.Unlock()

		release := make(chan struct{})
		var wg sync.WaitGroup
		wg.Add(3)
		go func() {
			defer wg.Done()
			<-release
			_, _ = f.StartSocks5(0)
		}()
		go func() {
			defer wg.Done()
			<-release
			_, _ = f.StartForward("100.64.0.1", 4096, 0)
		}()
		go func() {
			defer wg.Done()
			<-release
			f.Close()
		}()
		close(release)
		wg.Wait()

		f.forwardMu.RLock()
		socks := f.socks
		count := len(f.forwards)
		f.forwardMu.RUnlock()
		if socks != nil || count != 0 {
			t.Fatalf("raced Close leaked listeners: socks=%v forwards=%d, want none", socks != nil, count)
		}
		if got := f.GetSocksPort(); got != 0 {
			t.Fatalf("socks port = %d after raced Close, want 0", got)
		}
	}
}

func TestSetAndroidNetworkInterfaces(t *testing.T) {
	f := New()
	payload := `[{"name":"wlan0","index":30,"mtu":1500,"up":true,"broadcast":true,"loopback":false,"pointToPoint":false,"multicast":true,"addrs":[{"ip":"192.168.31.65","prefixLen":24}]}]`
	if err := f.SetAndroidNetworkInterfaces(payload, "wlan0"); err != nil {
		t.Fatalf("SetAndroidNetworkInterfaces() error = %v", err)
	}
	ifaces, err := androidInterfaces()
	if err != nil {
		t.Fatalf("androidInterfaces() error = %v", err)
	}
	if len(ifaces) != 1 || ifaces[0].Name != "wlan0" {
		t.Fatalf("interfaces = %#v, want wlan0", ifaces)
	}
	if len(ifaces[0].AltAddrs) != 1 || ifaces[0].AltAddrs[0].String() != "192.168.31.65/24" {
		t.Fatalf("addresses = %#v, want 192.168.31.65/24", ifaces[0].AltAddrs)
	}
}

func TestSetAndroidNetworkInterfacesRejectsInvalidJSON(t *testing.T) {
	f := New()
	if err := f.SetAndroidNetworkInterfaces("not-json", ""); err == nil {
		t.Fatal("accepted invalid Android interface JSON")
	}
}

func TestApplyAndroidDirs(t *testing.T) {
	for _, key := range []string{"TS_LOGS_DIR", "TMPDIR", "HOME"} {
		t.Setenv(key, "")
	}
	if err := applyAndroidDirs("/data/app/tailscale"); err != nil {
		t.Fatalf("applyAndroidDirs() error = %v", err)
	}
	for key, want := range map[string]string{
		"TS_LOGS_DIR": "/data/app/tailscale",
		"TMPDIR":      "/data/app/tailscale",
		"HOME":        "/data/app/tailscale",
	} {
		if got := os.Getenv(key); got != want {
			t.Errorf("%s = %q, want %q", key, got, want)
		}
	}
}

func TestSetEphemeral(t *testing.T) {
	f := New()
	if f.ephemeral {
		t.Fatal("new forwarder is ephemeral by default")
	}
	f.SetEphemeral(true)
	if !f.ephemeral {
		t.Fatal("SetEphemeral(true) did not stick")
	}
	f.SetEphemeral(false)
	if f.ephemeral {
		t.Fatal("SetEphemeral(false) did not stick")
	}
}

// A status poll while the node is still starting must not touch the live tsnet
// server: doing so dereferences an uninitialized backend and kills the process.
func TestStatusWhileConnectingDoesNotReadTsnet(t *testing.T) {
	f := New()
	f.mu.Lock()
	f.server = &tsnet.Server{}
	f.phase = "connecting"
	f.mu.Unlock()

	state := f.Status()
	if state.Phase != "connecting" {
		t.Fatalf("phase = %q, want connecting", state.Phase)
	}
	if len(state.LocalAddresses) != 0 {
		t.Fatalf("local addresses = %#v, want none while connecting", state.LocalAddresses)
	}
}

func TestStatusReturnsCachedAddresses(t *testing.T) {
	f := New()
	f.mu.Lock()
	f.phase = "connected"
	f.localAddresses = []string{"100.64.0.7", "fd7a::7"}
	f.mu.Unlock()

	state := f.Status()
	if len(state.LocalAddresses) != 2 {
		t.Fatalf("local addresses = %#v, want 2 entries", state.LocalAddresses)
	}
	if got := f.GetTailscaleIPv4(); got != "100.64.0.7" {
		t.Fatalf("ipv4 = %q, want 100.64.0.7", got)
	}
	if got := f.GetTailscaleIPv6(); got != "fd7a::7" {
		t.Fatalf("ipv6 = %q, want fd7a::7", got)
	}
	// Callers must not be able to mutate the forwarder's cache.
	state.LocalAddresses[0] = "mutated"
	if got := f.GetTailscaleIPv4(); got != "100.64.0.7" {
		t.Fatalf("ipv4 = %q after caller mutation, want 100.64.0.7", got)
	}
}

func TestCloseClearsCachedAddresses(t *testing.T) {
	f := New()
	f.mu.Lock()
	f.phase = "connected"
	f.localAddresses = []string{"100.64.0.7"}
	f.mu.Unlock()

	f.Close()
	if got := f.Status().LocalAddresses; len(got) != 0 {
		t.Fatalf("local addresses = %#v after Close, want none", got)
	}
}

// Close during a pending enrollment must abort the wait but leave the server to
// its owning connect goroutine, which is the only one allowed to touch the
// tsnet Start/Up critical section.
func TestCloseWhileConnectingCancelsWithoutClosing(t *testing.T) {
	f := New()
	ctx, cancel := context.WithCancel(context.Background())
	server := &tsnet.Server{}
	done := make(chan struct{})
	f.mu.Lock()
	f.server = server
	f.serverDone = done
	f.enrollCancel = cancel
	f.phase = "connecting"
	f.mu.Unlock()

	f.Close()

	select {
	case <-ctx.Done():
	default:
		t.Fatal("Close did not abort the in-flight enrollment")
	}
	if got := f.Status().Phase; got != "closed" {
		t.Fatalf("phase = %q after Close, want closed", got)
	}
	select {
	case <-done:
		t.Fatal("Close closed the server owned by the connect goroutine")
	default:
	}
	// The drain signal must stay reachable so a restart waits for the owner's
	// teardown instead of booting a second node on the same state directory.
	f.mu.RLock()
	kept := f.serverDone == done
	f.mu.RUnlock()
	if !kept {
		t.Fatal("Close cleared the in-flight drain signal")
	}

	// The owning goroutine performs the teardown and signals drain.
	_ = server.Close()
	close(done)
	select {
	case <-done:
	default:
		t.Fatal("drain signal missing after owner teardown")
	}
}

// A connected Close must keep the drain signal set until the server is actually
// closed, so a concurrent restart necessarily waits out the teardown.
func TestCloseOnConnectedKeepsDrainSignal(t *testing.T) {
	f := New()
	server := &tsnet.Server{}
	done := make(chan struct{})
	f.mu.Lock()
	f.server = server
	f.serverDone = done
	f.phase = "connected"
	f.mu.Unlock()

	f.Close()

	select {
	case <-done:
	default:
		t.Fatal("Close did not signal the drain after closing the server")
	}
	f.mu.RLock()
	kept := f.serverDone == done
	f.mu.RUnlock()
	if !kept {
		t.Fatal("Close cleared the drain signal before a restart could wait on it")
	}
}

func TestFailInFlightSignalsDrain(t *testing.T) {
	f := New()
	server := &tsnet.Server{}
	done := make(chan struct{})
	f.mu.Lock()
	f.server = server
	f.serverDone = done
	f.phase = "connecting"
	f.mu.Unlock()

	err := f.failInFlight(server, done, errors.New("boom"))
	if err == nil {
		t.Fatal("failInFlight returned nil error")
	}
	select {
	case <-done:
	default:
		t.Fatal("failInFlight did not signal drain")
	}
	if got := f.Status().Phase; got != "error" {
		t.Fatalf("phase = %q, want error", got)
	}
	f.mu.RLock()
	registered := f.server != nil || f.serverDone != nil
	f.mu.RUnlock()
	if registered {
		t.Fatal("failed attempt stayed registered")
	}
}

// A teardown from an older attempt must not signal the drain of, or unregister,
// a newer attempt that already took over.
func TestFailInFlightDisplacedPreservesNewRegistration(t *testing.T) {
	f := New()
	oldServer := &tsnet.Server{}
	oldDone := make(chan struct{})
	newServer := &tsnet.Server{}
	newDone := make(chan struct{})
	f.mu.Lock()
	f.server = newServer
	f.serverDone = newDone
	f.phase = "connecting"
	f.mu.Unlock()

	_ = f.failInFlight(oldServer, oldDone, errors.New("aborted"))
	select {
	case <-oldDone:
	default:
		t.Fatal("old attempt drain not signalled")
	}
	select {
	case <-newDone:
		t.Fatal("displaced teardown signalled the new attempt's drain")
	default:
	}
	f.mu.RLock()
	sameServer := f.server == newServer
	sameDone := f.serverDone == newDone
	f.mu.RUnlock()
	if !sameServer || !sameDone {
		t.Fatal("displaced teardown clobbered the new attempt's registration")
	}
}

func TestWaitServerDrained(t *testing.T) {
	f := New()

	f.waitServerDrained(nil)

	done := make(chan struct{})
	close(done)
	f.waitServerDrained(done)

	inflight := make(chan struct{})
	released := make(chan struct{})
	go func() {
		f.waitServerDrained(inflight)
		close(released)
	}()
	select {
	case <-released:
		t.Fatal("waitServerDrained returned before the drain signal")
	default:
	}
	close(inflight)
	select {
	case <-released:
	case <-time.After(5 * time.Second):
		t.Fatal("waitServerDrained did not return after the drain signal")
	}
}
