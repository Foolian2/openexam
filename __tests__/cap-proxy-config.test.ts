import { describe, expect, it } from "vitest"
import { readFileSync } from "node:fs"
import nextConfig from "@/next.config.mjs"
import { PUBLIC_ROUTES } from "@/proxy"

// The cap proxy regressed once already (widget endpoint baked to the Cap
// service's direct URL + proxy 307 redirect), and both fixes were verified
// only manually. These assertions pin the two config surfaces that made the
// widget reachable: the rewrite shape and the proxy's public-route list.
describe("cap proxy configuration", () => {
  it("rewrites only site-key-shaped challenge/redeem paths", async () => {
    const rewrites = ((await nextConfig.rewrites?.()) ??
      []) as { source: string; destination: string }[]
    expect(rewrites).toHaveLength(1)
    expect(rewrites[0].source).toBe(
      "/cap-api/:siteKey([a-f0-9]{10})/:action(challenge|redeem)"
    )
    expect(rewrites[0].destination).toContain("/:siteKey/:action")
  })

  it("keeps /cap-api exempt from the proxy auth gate", () => {
    expect(PUBLIC_ROUTES).toContain("/cap-api")
  })

  // Cap 4 ignores forwarding headers it isn't told to trust; without this all
  // visitors share one rate limit and a class locks itself out of sign-in.
  it("has cap trust the client IP header nginx sets", () => {
    const { settings } = JSON.parse(
      readFileSync("infra/cap/settings.json", "utf8")
    )
    expect(settings.headers.ipHeader).toBe("X-Real-IP")

    const location = readFileSync("nginx/nginx.conf", "utf8").match(
      /location ~ "\^\/cap-api\/[\s\S]*?\n {8}\}/
    )?.[0]
    expect(location).toContain("proxy_set_header X-Real-IP $remote_addr;")

    const compose = readFileSync("docker-compose.prod.yml", "utf8")
    expect(compose).toContain("CAP_SETTINGS_FILE: /etc/cap/settings.json")
    expect(compose).toContain(
      "./infra/cap/settings.json:/etc/cap/settings.json:ro"
    )
  })
})
