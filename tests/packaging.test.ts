import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";

test("package allowlist excludes arbitrary local extensions", () => {
  const packageJson = JSON.parse(readFileSync("package.json", "utf8"));
  assert.equal(packageJson.version, "2.4.0");
  assert.equal(packageJson.engines.node, ">=22.0.0");
  assert.equal(packageJson.license, "MIT");
  assert.equal(
    packageJson.repository.url,
    "git+https://github.com/Beledarian/mcp-local-memory.git",
  );
  assert.ok(packageJson.files.includes("CHANGELOG.md"));
  assert.ok(packageJson.files.includes("extensions/soul_maintenance.js"));
  assert.ok(packageJson.files.includes("docs/image.png"));
  assert.ok(packageJson.files.includes("docs/detailed_prompt.md"));
  assert.ok(packageJson.files.includes("docs/example_instructions.md"));
  assert.ok(packageJson.files.includes("docs/example_prompt.md"));
  assert.ok(packageJson.files.includes("scripts/normalize-importance.mjs"));
  assert.ok(packageJson.files.includes("scripts/reembed.mjs"));
  assert.ok(packageJson.files.includes("scripts/retag-memories.mjs"));
  assert.ok(packageJson.files.includes("scripts/smoke-live-mcp.mjs"));
  assert.ok(
    packageJson.files.includes(
      "scripts/build-sqlite-vec-windows-arm64.ps1",
    ),
  );
  assert.ok(
    packageJson.files.includes(
      "vendor/sqlite-vec/windows-arm64/vec0.dll",
    ),
  );
  assert.ok(!packageJson.files.includes("extensions/**/*"));
  const arm64DllHash = createHash("sha256")
    .update(readFileSync("vendor/sqlite-vec/windows-arm64/vec0.dll"))
    .digest("hex");
  assert.equal(
    arm64DllHash,
    "995e679c4098d5e266719637c86a85bead623bf9850f4b250c6180593047723c",
  );
});

test("package-lock.json aligns sqlite-vec platform versions and uses public npm registry", () => {
  const packageJson = JSON.parse(readFileSync("package.json", "utf8"));
  const lock = JSON.parse(readFileSync("package-lock.json", "utf8")) as {
    packages: Record<
      string,
      {
        version?: string;
        resolved?: string;
        link?: boolean;
        inBundle?: boolean;
        dependencies?: Record<string, string>;
        optionalDependencies?: Record<string, string>;
      }
    >;
  };

  assert.equal(
    lock.packages[""].dependencies?.["sqlite-vec"],
    packageJson.dependencies["sqlite-vec"],
  );
  assert.equal(
    lock.packages[""].optionalDependencies?.["sqlite-vec-linux-arm64"],
    undefined,
  );

  const sqliteVecPkg = lock.packages["node_modules/sqlite-vec"];
  assert.ok(sqliteVecPkg, "expected node_modules/sqlite-vec entry in package-lock.json");
  assert.ok(
    sqliteVecPkg.optionalDependencies &&
      Object.keys(sqliteVecPkg.optionalDependencies).length > 0,
    "expected sqlite-vec platform optionalDependencies in package-lock.json",
  );

  for (const [dep, expectedVer] of Object.entries(sqliteVecPkg.optionalDependencies)) {
    const locked =
      lock.packages[`node_modules/sqlite-vec/node_modules/${dep}`] ??
      lock.packages[`node_modules/${dep}`];
    assert.equal(
      locked?.version,
      expectedVer,
      `expected ${dep} to lock at ${expectedVer}, got ${locked?.version}`,
    );
  }

  for (const [key, pkg] of Object.entries(lock.packages)) {
    if (key === "" || pkg.link === true || pkg.inBundle === true) continue;
    assert.equal(
      typeof pkg.resolved,
      "string",
      `expected resolved URL for lockfile entry "${key}"`,
    );
    assert.match(
      pkg.resolved!,
      /^https:\/\/registry\.npmjs\.org\//,
      `expected public npm registry URL for "${key}", got "${pkg.resolved}"`,
    );
  }
});
