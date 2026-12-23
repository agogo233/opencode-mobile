package mobiletsnet

import "tailscale.com/net/netmon"

func updateAndroidDefaultRouteInterface(ifName string) {
	netmon.UpdateLastKnownDefaultRouteInterface(ifName)
}

// SetAndroidDefaultGateway hands the current default gateway to tsnet's
// Android network monitor so port-mapping (UPnP/PMP/PCP) discovery can find
// the home router even when /proc/net/route is unreadable on the app UID.
func (f *Forwarder) SetAndroidDefaultGateway(gateway string) {
	netmon.UpdateLastKnownDefaultGateway(gateway)
}
