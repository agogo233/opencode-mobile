// Metro bundler config: Expo's defaults, no wrapper (Sentry's Debug ID
// embedding was removed together with the Sentry SDK).
const { getDefaultConfig } = require("expo/metro-config")

/** @type {import('expo/metro-config').MetroConfig} */
const config = getDefaultConfig(__dirname)

module.exports = config

// LaTeX math (#361, docs/latex-math.md): @mathjax/src's CJS SVG output
// requires `#default-font/svg/default.js`, a package-imports specifier
// Metro cannot resolve (proven by the bundle build failing on it). Alias
// it to the font package's CJS entry — the only config change the design
// permits, and only because the bundle proof demanded it.
const defaultResolveRequest = config.resolver.resolveRequest
config.resolver.resolveRequest = (context, moduleName, platform) => {
  if (moduleName.startsWith("#default-font/")) {
    const mapped = `@mathjax/mathjax-newcm-font/cjs/${moduleName.slice("#default-font/".length)}`
    return context.resolveRequest(context, mapped, platform)
  }
  if (defaultResolveRequest) return defaultResolveRequest(context, moduleName, platform)
  return context.resolveRequest(context, moduleName, platform)
}
