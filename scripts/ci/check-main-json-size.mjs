#!/usr/bin/env node
/**
 * GUARDRAIL: the committed main.json must stay under the headroom threshold. (#5905)
 *
 * WHY. `apps/fiab-console/deploy-templates/main.json` is submitted INLINE to ARM
 * (lib/setup/user-arm-deploy.ts), and ARM rejects a template over 4 MiB
 * (4,194,304 bytes). On 2026-12-21 it measured 4,182,283 B, 12,021 B under the
 * cap, so the next feature PR would have broken every deploy. The `single-sub`
 * topology moved to platform/fiab/bicep/single-sub.bicep and bought ~900 KB back.
 *
 * WHAT IS MEASURED. The byte length of the file in the checkout. In CI that is the
 * PR merge ref, which is the tree that would land. `.gitattributes` pins the file
 * to `eol=lf`, so the checkout bytes equal the committed blob
 * (`git cat-file -s HEAD:apps/fiab-console/deploy-templates/main.json`); check-deploy-template-sync.mjs
 * separately proves the file is byte-identical to a fresh compile of main.bicep.
 *
 * THRESHOLD. 3,800,000 B: about 394 KB below the ARM cap, so the guard goes red
 * while there is still room to move a module out, not at the wall. Do NOT raise the
 * ARM cap constant, and do not raise the threshold to make a PR pass: move the
 * modules into their own deploy unit (single-sub.bicep and health.bicep are the
 * precedents).
 *
 * Usage: node scripts/ci/check-main-json-size.mjs [path-to-main.json]
 */
import { statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const ARM_TEMPLATE_CAP_BYTES = 4 * 1024 * 1024; // 4,194,304: the ARM limit, never edited here
export const MAIN_JSON_THRESHOLD_BYTES = 3_800_000;

const HERE = dirname(fileURLToPath(import.meta.url));
export const MAIN_JSON = resolve(HERE, '..', '..', 'apps/fiab-console/deploy-templates/main.json');

/** Pure verdict, so the test can feed it any size. */
export function verdict(bytes, threshold = MAIN_JSON_THRESHOLD_BYTES) {
  if (!Number.isInteger(bytes) || bytes <= 0) {
    return { ok: false, message: `main.json measured ${bytes} bytes: an empty or unreadable template is not a pass.` };
  }
  if (bytes > threshold) {
    return {
      ok: false,
      message:
        `main.json is ${bytes} B, over the ${threshold} B threshold (ARM cap ${ARM_TEMPLATE_CAP_BYTES} B, ` +
        `${ARM_TEMPLATE_CAP_BYTES - bytes} B left). Move modules out of main.bicep into their own deploy unit ` +
        `(see platform/fiab/bicep/single-sub.bicep); do not raise the threshold.`,
    };
  }
  return { ok: true, message: `main.json is ${bytes} B, ${threshold - bytes} B under the ${threshold} B threshold.` };
}

export function measure(path = MAIN_JSON) {
  return statSync(path).size;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const v = verdict(measure(process.argv[2] ? resolve(process.argv[2]) : MAIN_JSON));
  console.log(`[main-json-size] ${v.ok ? 'PASS' : 'FAIL'} - ${v.message}`);
  process.exit(v.ok ? 0 : 1);
}
