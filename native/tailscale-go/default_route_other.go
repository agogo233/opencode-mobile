//go:build !android

package mobiletsnet

func updateAndroidDefaultRouteInterface(string) {}

// SetAndroidDefaultGateway is the non-Android no-op of the Android method; it
// exists so the package's method set is identical across builds.
func (f *Forwarder) SetAndroidDefaultGateway(string) {}
