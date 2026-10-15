// Pure remote-URL parsing — the host is what decides which stored credential a
// clone authenticates with (see resolveAuthForUrl in src/lib/gitops/auth.ts),
// so every spelling git accepts has to reduce to the same host, and a LOCAL
// path has to reduce to none at all (a path is not authenticated, and treating
// one as a host would hand a token to a clone that needs no credential).
//
//   npm run test:unit -- tests/gitops/remote-url.test.ts
import { test, expect } from "@playwright/test";
import { remoteHost, isRemoteUrl } from "../../src/lib/gitops/remote-url";

test("every spelling of one remote reduces to the same host", () => {
  const spellings = [
    "https://gitlab.example.com/alex/app.git",
    "https://GitLab.Example.com/alex/app.git",
    "https://alex@gitlab.example.com/alex/app.git",
    "https://gitlab.example.com:8443/alex/app.git",
    "http://gitlab.example.com/alex/app.git",
    "ssh://git@gitlab.example.com:2222/alex/app.git",
    "git@gitlab.example.com:alex/app.git",
    "git://gitlab.example.com/alex/app.git",
    "  https://gitlab.example.com/alex/app.git  ",
  ];
  for (const url of spellings) {
    expect(remoteHost(url), url).toBe("gitlab.example.com");
    expect(isRemoteUrl(url), url).toBe(true);
  }
});

test("a local path is not a remote, so no credential applies to it", () => {
  // The unit suite registers repositories from local origins; resolving a host
  // for one of these would send a token to a clone that needs none.
  for (const p of ["/srv/repos/app.git", "./origin-src", "../origin-src", "file:///srv/repos/app.git", ""]) {
    expect(remoteHost(p), p).toBeNull();
    expect(isRemoteUrl(p), p).toBe(false);
  }
});

test("two different hosts never compare equal", () => {
  expect(remoteHost("https://gitlab.com/a/b.git")).not.toBe(remoteHost("https://gitlab.example.com/a/b.git"));
  expect(remoteHost("git@github.com:a/b.git")).toBe("github.com");
});
