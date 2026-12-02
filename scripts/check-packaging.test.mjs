/**
 * Tests the import scan in check-packaging.mjs. The install-and-load half needs a
 * build and the npm registry, so CI runs it as `yarn check:packaging`.
 *
 * Also checks how the workspace's own manifests declare `@opentelemetry/api`, which
 * needs neither.
 */
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { importedPackages, undeclaredImports } from './check-packaging.mjs';

describe('importedPackages', () => {
  it('reads static imports, requires, side-effect imports and dynamic imports', () => {
    const source = [
      'import { a } from "pkg-a";',
      'const b = require("pkg-b");',
      'import "pkg-c";',
      'const d = await import("pkg-d");',
    ].join('\n');
    assert.deepEqual(importedPackages(source), ['pkg-a', 'pkg-b', 'pkg-c', 'pkg-d']);
  });

  it('reduces a subpath to its package, scoped or not', () => {
    const source = 'import x from "@scope/pkg/deep/path"; import y from "plain/sub";';
    assert.deepEqual(importedPackages(source), ['@scope/pkg', 'plain']);
  });

  it('ignores Node builtins, with or without the node: prefix', () => {
    assert.deepEqual(importedPackages('import fs from "node:fs"; const p = require("path");'), []);
  });

  it('ignores relative imports', () => {
    assert.deepEqual(importedPackages('import x from "./x.js"; import y from "../y.js";'), []);
  });

  it('does not read an interpolated string as an import', () => {
    assert.deepEqual(importedPackages('throw new Error(`no dataset from "${projectKey}"`);'), []);
  });
});

describe('undeclaredImports', () => {
  const files = ['const { ChatAnthropic } = await import("@langchain/anthropic");'];

  it('reports a dynamically imported package the manifest does not declare', () => {
    assert.deepEqual(undeclaredImports({ name: 'pkg' }, files), ['@langchain/anthropic']);
  });

  it('accepts a package declared as an optional peer', () => {
    const manifest = {
      name: 'pkg',
      peerDependencies: { '@langchain/anthropic': '>=1.0' },
      peerDependenciesMeta: { '@langchain/anthropic': { optional: true } },
    };
    assert.deepEqual(undeclaredImports(manifest, files), []);
  });

  it('accepts a package declared as a dependency, and the package importing itself', () => {
    const manifest = { name: 'pkg', dependencies: { '@langchain/anthropic': '^1.0.0' } };
    assert.deepEqual(undeclaredImports(manifest, [...files, 'import x from "pkg/experimental";']), []);
  });
});

describe('@opentelemetry/api declarations', () => {
  // AIC-4040. Each copy of the API in a process reads the shared OTel globals only when the copy
  // that registered them is the same minor version or newer; otherwise every span this SDK starts
  // is silently a no-op. As a `dependency`, the API can be installed again under one of our
  // packages, whenever the application's own copy does not satisfy our range. As a peer it
  // resolves to the application's copy, so there is only one.
  const packagesDir = resolve(fileURLToPath(import.meta.url), '..', '..', 'packages');
  const API = '@opentelemetry/api';

  /** Whether the package's shipped source imports the API. A package with no `src` imports nothing. */
  const importsApi = (dir) =>
    existsSync(join(dir, 'src')) &&
    readdirSync(join(dir, 'src'), { recursive: true })
      .map(String)
      .filter((file) => /\.tsx?$/.test(file) && !file.includes('__tests__') && !/\.test\.tsx?$/.test(file))
      .some((file) => importedPackages(readFileSync(join(dir, 'src', file), 'utf8')).includes(API));

  /**
   * Every workspace package that imports the API or declares it, with its manifest. A package that
   * only passes the peer through (`@launchdarkly/ai-node`) declares it without importing it.
   */
  const apiPackages = readdirSync(packagesDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(join(packagesDir, entry.name, 'package.json')))
    .map((entry) => join(packagesDir, entry.name))
    .map((dir) => ({
      manifest: JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')),
      imports: importsApi(dir),
    }))
    .filter(
      ({ manifest, imports }) => imports || manifest.dependencies?.[API] != null || manifest.peerDependencies?.[API] != null,
    );

  it('finds the packages that import it, and the one that passes it through', () => {
    // Guards the scan itself: an empty list would pass every check below.
    const names = apiPackages.map(({ manifest }) => manifest.name);
    assert.ok(names.includes('@launchdarkly/ai-server'));
    assert.ok(names.includes('@launchdarkly/ai-node'));
  });

  for (const { manifest, imports } of apiPackages) {
    describe(manifest.name, () => {
      it('does not list it in dependencies', () => {
        assert.equal(manifest.dependencies?.[API], undefined);
      });

      it('lists it as a required peer dependency', () => {
        assert.equal(typeof manifest.peerDependencies?.[API], 'string');
        assert.notEqual(manifest.peerDependenciesMeta?.[API]?.optional, true);
      });

      if (imports) {
        it('lists it in devDependencies, so the workspace still installs it', () => {
          assert.equal(typeof manifest.devDependencies?.[API], 'string');
        });
      }
    });
  }

  it('uses one peer range across every package', () => {
    const ranges = new Set(apiPackages.map(({ manifest }) => manifest.peerDependencies?.[API]));
    assert.equal(ranges.size, 1, `peer ranges differ: ${[...ranges].join(', ')}`);
  });
});
