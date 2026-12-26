/**
 * Phase 2 — Notebook provisioner.
 *
 * Imports a NotebookContent bundle (cells + defaultLang) as a real, runnable
 * notebook into whichever data engine the Loom is wired to. Azure-native is
 * the DEFAULT (no-fabric-dependency.md); each backend is a real REST import —
 * never a mock:
 *
 *   1. Azure Synapse Analytics (DEFAULT when LOOM_SYNAPSE_WORKSPACE is set).
 *      PUT https://{ws}.dev.azuresynapse.net/notebooks/{name}?api-version=2020-12-01
 *      with a Jupyter nbformat-4 notebook artifact (code + markdown cells).
 *      This is the same Synapse Studio notebook artifact you would author in
 *      the portal — fully runnable against a Spark Big Data pool.
 *
 *   2. Azure Databricks (when LOOM_DATABRICKS_HOSTNAME is set and Synapse is
 *      not). POST /api/2.0/workspace/import with the cells serialized to
 *      Databricks SOURCE format (`# Databricks notebook source`,
 *      `# COMMAND ----------` cell delimiters, `# MAGIC %md` for
 *      markdown/non-default-language cells). Lands a real notebook under
 *      /Shared/loom-installs/<displayName>.
 *
 *   3. Fabric — STRICTLY OPT-IN (LOOM_NOTEBOOK_BACKEND=fabric AND
 *      target.fabricWorkspaceId bound; a bound workspace alone never selects
 *      Fabric). POST /v1/workspaces/{wsid}/notebooks (create item) then
 *      updateDefinition with the cells inline-base64 as an .ipynb part.
 *      Idempotent: an existing same-named notebook is updateDefinition'd.
 *
 * Honest infra gate (per .claude/rules/no-vaporware.md): when no Azure engine
 * is configured (and Fabric isn't opted into) we return status:'remediation'
 * naming the exact env var to set — never a "bind a Fabric workspace" ask.
 * Fabric 401/403 (opt-in path) also gates with the verbatim error + the role
 * grant required.
 */
import { createFabricObject, denyForeignObject, ownAccountGate } from '@/lib/install/fabric-object';
import { createNotebook, listNotebooks, updateNotebookDefinition, FabricError, fabricHint } from '@/lib/azure/fabric-client';
import {
  synapseConfigGate,
  synapseArtifactExists,
  upsertNotebook as upsertSynapseNotebook,
  type SynapseNotebook,
} from '@/lib/azure/synapse-artifacts-client';
import {
  databricksConfigGate,
  importNotebook as importDatabricksNotebook,
  mkdirsWorkspace as mkdirsDatabricksWorkspace,
} from '@/lib/azure/databricks-client';
import { defaultNotebookRoot } from '@/app/api/items/databricks-notebook/_lib/notebook-path-scope';
import { loadOwner, objectRef, ownArtifactName, recordCreatedObject } from '@/lib/azure/created-objects';
import type { Provisioner, ProvisionerInput, ProvisionResult } from './types';
import { resolveInfraResidual } from './types';
import { trimEdges } from '@/lib/util/trim';

/**
 * #3530 — PREPEND a `%pip install` bootstrap cell for the packages the bundle
 * declares in `content.requiredLibraries`.
 *
 * The defect this closes: an app-installed notebook whose cells import
 * `azure.search.documents` / `openai` landed on a Spark pool whose stock image
 * has neither, so Run-all stopped at the first import with
 * `ModuleNotFoundError` and the editor's environment selector said "No
 * environment attached". Nothing in the install path used the session-package
 * mechanism that already existed on BOTH ends: the run route
 * (`app/api/items/notebook/[id]/run/route.ts`) detects an inline
 * `%pip install` and forces it onto the pyspark session, and the Synapse pools
 * bicep already sets `sessionLevelPackagesEnabled: true`. So the missing piece
 * was a cell, not a capability.
 *
 * Per `auto-bind-by-default.md` the platform installs what the content it
 * shipped needs — telling the user to attach an environment first is the
 * user-performed plumbing that rule forbids.
 *
 * IDEMPOTENT, and it has to be: install is re-runnable and the same content is
 * handed to the Synapse / Databricks / Fabric artifact builders. The marker
 * comment on the first line is the identity check, so re-provisioning does not
 * stack N bootstrap cells on the same notebook.
 *
 * Package names are filtered to the pip-safe charset before they reach a magic
 * line: this string is executed by the kernel, so a name carrying a shell/magic
 * metacharacter is dropped rather than escaped. Nothing legitimate is lost —
 * PEP 508 distribution names are `[A-Za-z0-9._-]`, and a version pin
 * (`openai==1.2.3`) or an extra (`pkg[all]`) stays within the allowed set.
 */
export const PIP_BOOTSTRAP_MARKER = '# loom:required-libraries';

/** PEP 508 distribution name + the pin/extra syntax pip accepts on a bare argument. */
const PIP_SAFE = /^[A-Za-z0-9][A-Za-z0-9._[\]<>=!~,+-]*$/;

/** The packages from `content.requiredLibraries` that are safe to pass to pip. */
export function pipPackagesFor(content: unknown): string[] {
  const raw = (content as any)?.requiredLibraries;
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const p of raw) {
    const s = String(p).trim();
    if (!s || !PIP_SAFE.test(s) || seen.has(s)) continue;
    seen.add(s);
    out.push(s);
  }
  return out;
}

/**
 * Return `content` with a `%pip install` bootstrap cell as its FIRST cell when
 * the bundle declares packages, or `content` unchanged when it declares none
 * (or already carries the bootstrap).
 *
 * BOUNDARY LIMITATION, NAMED RATHER THAN IMPLIED (`cloud-parity.md`). The cell
 * emitted below is a BARE `%pip install` — no `--index-url`, no
 * `--trusted-host`, no `--find-links`. It therefore resolves against public
 * PyPI, and this repo currently has no boundary-aware feed of any kind:
 * measured across `apps/fiab-console` and `platform/fiab/bicep`, there are ZERO
 * occurrences of `--index-url` / `--extra-index-url` / `PIP_INDEX_URL` /
 * `--trusted-host` / `--find-links` / `pip.conf` outside this comment. In a
 * GCC-High or IL5 pool whose egress is restricted to private endpoints this
 * cell fails and takes every downstream cell with it, so a bundle that declares
 * `requiredLibraries` works in Commercial and does NOT work in those
 * boundaries. That is not a regression — before this mechanism existed the same
 * notebook failed in Gov too, two cells later, with `ModuleNotFoundError` — but
 * per `cloud-parity.md` a Commercial-only fix is INCOMPLETE, not done.
 *
 * The two bundles most affected are the sovereign-facing ones
 * (`app-federal-data-mesh`, `app-sovereign-ai-agents`). Closing it needs one of:
 * a boundary-aware package feed (an Azure Artifacts / devpi upstream the deploy
 * provisions and threads in, per `auto-bind-by-default.md` §5 — an env var the
 * operator must set by hand would itself be a violation), a pre-baked Synapse
 * pool image, or a Databricks cluster-scoped library. Tracked on #3530.
 */
export function withRequiredLibraryBootstrap<T>(content: T): T {
  const pkgs = pipPackagesFor(content);
  if (pkgs.length === 0) return content;
  const cells: any[] = Array.isArray((content as any)?.cells) ? (content as any).cells : [];
  const first = cells[0];
  const firstSource = typeof first?.source === 'string'
    ? first.source
    : Array.isArray(first?.source) ? first.source.join('') : '';
  if (firstSource.includes(PIP_BOOTSTRAP_MARKER)) return content;
  const bootstrap = {
    type: 'code',
    lang: 'pyspark',
    source:
      `${PIP_BOOTSTRAP_MARKER} — installed by Loom because this notebook imports them.\n` +
      `# Session-scoped: it runs on the live Spark session, so no pool restart and no\n` +
      `# environment to attach by hand. Re-running it is a no-op once satisfied.\n` +
      `%pip install ${pkgs.join(' ')}`,
  };
  return { ...(content as any), cells: [bootstrap, ...cells] } as T;
}

/** Normalize a bundle cell to { type, lang, sourceLines[] } regardless of the
 * legacy alias used (`type`/`kind`, `lang`/`language`, string|string[] source). */
function normalizeCell(c: any): { isMarkdown: boolean; lang?: string; sourceLines: string[] } {
  const cellType = (c?.type ?? c?.kind) === 'markdown' ? 'markdown' : 'code';
  const isMarkdown = cellType === 'markdown';
  const lang = c?.lang ?? c?.language;
  let sourceLines: string[];
  if (typeof c?.source === 'string') {
    // Split keeping the trailing newline on every line except the last —
    // the standard Jupyter `source` array convention.
    sourceLines = c.source.split('\n').map((line: string, i: number, arr: string[]) =>
      i < arr.length - 1 ? line + '\n' : line,
    );
  } else if (Array.isArray(c?.source)) {
    sourceLines = c.source as string[];
  } else {
    sourceLines = [];
  }
  return { isMarkdown, lang, sourceLines };
}

/** Build a minimal Fabric notebook definition with one cell per bundle cell. */
function buildDefinition(content: any, displayName: string): { format: string; parts: Array<{ path: string; payload: string; payloadType: 'InlineBase64' }> } {
  const defaultLang = content?.defaultLang || 'pyspark';
  const cells: any[] = Array.isArray(content?.cells) ? content.cells : [];
  // Fabric expects a Jupyter-style .ipynb structure: cells[] with cell_type,
  // source (array of strings), language metadata.
  const ipynb = {
    nbformat: 4,
    nbformat_minor: 5,
    metadata: {
      kernelspec: { display_name: 'Synapse Pyspark', language: defaultLang === 'sparksql' ? 'sql' : defaultLang, name: defaultLang },
      language_info: { name: defaultLang === 'sparksql' ? 'sql' : 'python' },
      microsoft: { language: defaultLang, language_group: 'synapse_pyspark' },
    },
    cells: cells.map((c) => {
      // Canonical NotebookCell schema (lib/types/notebook-cell.ts) uses
      // `type` ('code'|'markdown') and `lang`. normalizeCell() also accepts
      // the legacy `kind`/`language` aliases so older bundles keep working.
      const { isMarkdown, lang: cellLang, sourceLines } = normalizeCell(c);
      return {
        cell_type: isMarkdown ? 'markdown' : 'code',
        execution_count: null,
        // Per-cell language metadata only meaningful for code cells.
        metadata: !isMarkdown && cellLang ? { microsoft: { language: cellLang } } : {},
        outputs: isMarkdown ? undefined : [],
        source: sourceLines,
      };
    }),
  };
  const payload = Buffer.from(JSON.stringify(ipynb), 'utf-8').toString('base64');
  return {
    format: 'ipynb',
    parts: [
      {
        path: 'notebook-content.ipynb',
        payload,
        payloadType: 'InlineBase64',
      },
      {
        path: '.platform',
        payload: Buffer.from(JSON.stringify({
          $schema: 'https://developer.microsoft.com/json-schemas/fabric/gitIntegration/platformProperties/2.0.0/schema.json',
          metadata: { type: 'Notebook', displayName },
          config: { version: '2.0' },
        }), 'utf-8').toString('base64'),
        payloadType: 'InlineBase64',
      },
    ],
  };
}

/** Map the bundle's defaultLang to a Synapse kernel language token. */
function synapseKernelLang(defaultLang: string): { kernel: string; languageInfo: string; magicLang: string } {
  // Synapse notebook artifacts carry a kernelspec + language_info.metadata
  // exactly like a Jupyter notebook. PySpark is the Synapse default.
  if (defaultLang === 'sparksql' || defaultLang === 'sql') {
    return { kernel: 'synapse_pyspark', languageInfo: 'sql', magicLang: 'sql' };
  }
  if (defaultLang === 'csharp' || defaultLang === 'spark') {
    return { kernel: 'synapse_pyspark', languageInfo: 'scala', magicLang: 'spark' };
  }
  return { kernel: 'synapse_pyspark', languageInfo: 'python', magicLang: 'pyspark' };
}

/** Build a real Synapse notebook artifact (Jupyter nbformat 4) from the
 * bundle. Code + markdown cells preserved; per-cell language carried in
 * the standard `metadata` so Synapse Studio renders each correctly. */
function buildSynapseNotebook(content: any, name: string, appId: string): SynapseNotebook {
  const defaultLang = content?.defaultLang || 'pyspark';
  const cells: any[] = Array.isArray(content?.cells) ? content.cells : [];
  const { kernel, languageInfo } = synapseKernelLang(defaultLang);
  return {
    name,
    properties: {
      description: `Installed from ${appId}`,
      nbformat: 4,
      nbformat_minor: 2,
      metadata: {
        kernelspec: { name: kernel, display_name: 'Synapse PySpark' },
        language_info: { name: languageInfo },
        microsoft: { language: defaultLang === 'sparksql' ? 'sparksql' : defaultLang },
      },
      cells: cells.map((c) => {
        const { isMarkdown, lang, sourceLines } = normalizeCell(c);
        return {
          cell_type: isMarkdown ? 'markdown' : 'code',
          metadata: !isMarkdown && lang ? { microsoft: { language: lang } } : {},
          source: sourceLines,
          ...(isMarkdown ? {} : { outputs: [], execution_count: null }),
        };
      }),
    },
  };
}

/** Map the bundle's defaultLang to a Databricks SOURCE notebook language. */
function databricksLang(defaultLang: string): { language: 'PYTHON' | 'SQL' | 'SCALA' | 'R'; magic: string } {
  if (defaultLang === 'sparksql' || defaultLang === 'sql') return { language: 'SQL', magic: 'sql' };
  if (defaultLang === 'spark' || defaultLang === 'scala') return { language: 'SCALA', magic: 'scala' };
  if (defaultLang === 'sparkr' || defaultLang === 'r') return { language: 'R', magic: 'r' };
  return { language: 'PYTHON', magic: 'python' };
}

/** Comment prefix for the SOURCE format header/magic lines, per notebook
 * default language (Databricks uses the language's line-comment token). */
function databricksCommentPrefix(language: 'PYTHON' | 'SQL' | 'SCALA' | 'R'): string {
  return language === 'SQL' ? '--' : language === 'SCALA' ? '//' : '#';
}

/**
 * Serialize the bundle cells into Databricks SOURCE format. The format is a
 * single text file the /api/2.0/workspace/import endpoint parses back into
 * cells:
 *   <cmt> Databricks notebook source     (header — sets the notebook language)
 *   <cell-1 source>
 *   <cmt> COMMAND ----------             (cell delimiter)
 *   <cmt> MAGIC %md                      (markdown / non-default-language cell)
 *   <cmt> MAGIC <line>
 *   ...
 * Markdown cells and cells whose language differs from the notebook default
 * are emitted as MAGIC blocks with the right `%<lang>` token so Databricks
 * renders/executes them exactly as authored.
 */
function buildDatabricksSource(content: any, displayName: string): { source: string; language: 'PYTHON' | 'SQL' | 'SCALA' | 'R' } {
  const defaultLang = content?.defaultLang || 'pyspark';
  const cells: any[] = Array.isArray(content?.cells) ? content.cells : [];
  const { language, magic: defaultMagic } = databricksLang(defaultLang);
  const cmt = databricksCommentPrefix(language);

  const cellBlocks: string[] = [];
  for (const c of cells) {
    const { isMarkdown, lang, sourceLines } = normalizeCell(c);
    const body = sourceLines.join('').replace(/\n$/, '');
    const cellMagic = databricksLang(lang || defaultLang).magic;
    // A cell is "native" (no MAGIC needed) when it's a code cell in the
    // notebook's default language. Everything else (markdown or a different
    // language) becomes a MAGIC block.
    const needsMagic = isMarkdown || cellMagic !== defaultMagic;
    if (!needsMagic) {
      cellBlocks.push(body);
    } else {
      const magicToken = isMarkdown ? 'md' : cellMagic;
      const lines = body.split('\n');
      const magicLines = [`${cmt} MAGIC %${magicToken}`, ...lines.map((l) => `${cmt} MAGIC ${l}`)];
      cellBlocks.push(magicLines.join('\n'));
    }
  }

  const header = `${cmt} Databricks notebook source`;
  const delimiter = `\n\n${cmt} COMMAND ----------\n\n`;
  const source = `${header}\n${cellBlocks.join(delimiter)}\n`;
  return { source, language };
}

/**
 * Provision on the configured Azure-native data engine (Synapse, then
 * Databricks) — the DEFAULT path per no-fabric-dependency.md. Returns a
 * ProvisionResult on success/gate, or null when neither backend is configured
 * (caller emits the combined remediation gate).
 */
async function provisionAzureNative(
  input: Pick<ProvisionerInput, 'content' | 'displayName' | 'appId' | 'cosmosItemId' | 'workspaceId'>,
  steps: string[],
): Promise<ProvisionResult | null> {
  // #3530 — the artifact that lands in Synapse / Databricks carries the
  // `%pip install` bootstrap, so Run-all works on the ENGINE too, not only in
  // the Loom editor.
  const content = withRequiredLibraryBootstrap(input.content);
  const pkgs = pipPackagesFor(input.content);
  if (pkgs.length) {
    steps.push(`Prepended a session-scoped '%pip install ${pkgs.join(' ')}' bootstrap cell (declared requiredLibraries).`);
  }
  const cellCount = (content as any)?.cells?.length || 0;

  // Explicit Databricks opt-in. The Azure-native DEFAULT precedence is Synapse
  // Spark (Hive) first, then Databricks — so a Loom with BOTH configured runs
  // notebooks on Synapse. When the operator explicitly selects Databricks
  // (LOOM_NOTEBOOK_BACKEND=databricks) AND Databricks is configured, prefer it
  // so the engine that runs the notebook matches the dialect the sample content
  // bundles emit for Databricks (Unity Catalog SQL). Without this, UC SQL would
  // land on Synapse Spark and fail to parse (the realtime-analytics CATALOG bug).
  const preferDatabricks = process.env.LOOM_NOTEBOOK_BACKEND === 'databricks' && !databricksConfigGate();

  // 1) Synapse dev-plane notebook artifact (skipped when Databricks is the
  //    explicitly selected engine).
  if (!preferDatabricks && !synapseConfigGate()) {
    const ws = process.env.LOOM_SYNAPSE_WORKSPACE!;
    steps.push(`No Fabric workspace bound — importing into Synapse workspace '${ws}'.`);
    // Synapse artifact names disallow spaces and several punctuation chars;
    // normalize to a safe artifact name while keeping it human-readable.
    const base = trimEdges(input.displayName.replace(/[^A-Za-z0-9_]+/g, '_'), '_') || 'loom_notebook';
    try {
      // The PUT replaces a notebook of the same name, so take a name that is
      // free or already this item's.
      const owner = await loadOwner(input.cosmosItemId, input.workspaceId);
      const own = await ownArtifactName(owner, 'synapse-notebook', base, (n) => synapseArtifactExists('notebooks', n));
      const safeName = own.name;
      if (safeName !== base) steps.push(`'${base}' is another notebook's name, so this notebook is '${safeName}'.`);
      const artifact = buildSynapseNotebook(content, safeName, input.appId);
      steps.push(`Built Synapse notebook artifact '${safeName}' with ${cellCount} cells.`);
      const saved = await upsertSynapseNotebook(safeName, artifact);
      if (own.isNew) await recordCreatedObject(owner, objectRef('synapse-notebook', safeName));
      steps.push('PUT /notebooks accepted (Synapse Studio artifact created).');
      return {
        status: 'created',
        resourceId: saved.id || `synapse:${ws}/notebooks/${safeName}`,
        secondaryIds: {
          synapseWorkspace: ws, synapseNotebook: safeName, backend: 'synapse',
          ...(pkgs.length ? { sessionPackages: pkgs.join(' ') } : {}),
        },
        steps,
      };
    } catch (e: any) {
      const msg = e?.message || String(e);
      const synapsePortalLink = `https://web.azuresynapse.net/?workspace=%2Fsubscriptions%2F${process.env.LOOM_SUBSCRIPTION_ID || ''}%2FresourceGroups%2F${process.env.LOOM_DLZ_RG || ''}%2Fproviders%2FMicrosoft.Synapse%2Fworkspaces%2F${ws}`;
      if (/\b401\b|\b403\b/.test(msg)) {
        return {
          status: 'remediation',
          gate: {
            reason: `Synapse dev-plane rejected the notebook import: ${msg}`,
            remediation:
              `Grant the Console UAMI the "Synapse Artifact Publisher" (or "Synapse Administrator") Synapse-RBAC role on workspace '${ws}'.`,
            link: synapsePortalLink,
          },
          steps,
        };
      }
      // A 5xx that survived upsertNotebook's 3-attempt retry is a transient
      // server-side failure in the workspace's artifact store — most often the
      // Synapse workspace's PRIMARY ADLS Gen2 account throwing a
      // BlobStorageClient exception (ErrorCode=1311) (#1576). Surface an honest
      // remediation gate naming the likely-culprit storage account instead of a
      // bare 'failed', matching the 401/403 gate shape — the notebook definition
      // is already saved and re-running install retries the import.
      if (/failed\s+5\d\d\b/.test(msg)) {
        return {
          status: 'remediation',
          gate: {
            reason: `Synapse dev-plane returned a server error importing the notebook after 3 attempts: ${msg}`,
            remediation:
              `This is typically a transient fault in the Synapse workspace's PRIMARY ADLS Gen2 storage account (the workspace 'BlobStorageClient' that backs the artifact store). Confirm the workspace default storage account is healthy and not firewalled off from the workspace, and that both the workspace managed identity and the Console UAMI hold "Storage Blob Data Contributor" on it, then re-run install for workspace '${ws}'.`,
            link: synapsePortalLink,
          },
          steps,
        };
      }
      return resolveInfraResidual(msg, `Confirm the Synapse workspace '${ws}' exists and grant the Console UAMI the "Synapse Artifact Publisher" (or "Synapse Administrator") Synapse-RBAC role on it.`, { steps });
    }
  }

  // 2) Databricks workspace import (SOURCE format).
  if (!databricksConfigGate()) {
    const host = process.env.LOOM_DATABRICKS_HOSTNAME!;
    steps.push(`No Fabric workspace or Synapse configured — importing into Databricks '${host}'.`);
    const { source, language } = buildDatabricksSource(content, input.displayName);
    const safeName = input.displayName.replace(/[\/]+/g, '_').trim() || 'loom-notebook';
    // The item's own folder, so an item of the same name keeps its notebook.
    const dir = defaultNotebookRoot(input.cosmosItemId);
    const path = `${dir}/${safeName}`;
    steps.push(`Built Databricks SOURCE notebook (${language}) with ${cellCount} cells → ${path}.`);
    try {
      await mkdirsDatabricksWorkspace(dir);
      await importDatabricksNotebook(path, language, source, true);
      steps.push('POST /api/2.0/workspace/import accepted (notebook landed, overwrite=true).');
      return {
        status: 'created',
        resourceId: `databricks:${host}${path}`,
        secondaryIds: {
          databricksHost: host, databricksPath: path, backend: 'databricks',
          ...(pkgs.length ? { sessionPackages: pkgs.join(' ') } : {}),
        },
        steps,
      };
    } catch (e: any) {
      const msg = e?.message || String(e);
      if (/\b401\b|\b403\b/.test(msg)) {
        return {
          status: 'remediation',
          gate: {
            reason: `Databricks rejected the notebook import: ${msg}`,
            remediation:
              `Add the Console UAMI as a workspace user/admin on Databricks '${host}' (SCIM bootstrap) with CAN MANAGE on /Shared.`,
            link: `https://${host}`,
          },
          steps,
        };
      }
      return resolveInfraResidual(msg, `Confirm Databricks workspace '${host}' is reachable and add the Console UAMI as a workspace user/admin (SCIM bootstrap) with CAN MANAGE on /Shared so it can import notebooks.`, { link: `https://${host}`, steps });
    }
  }

  return null;
}

export const notebookProvisioner: Provisioner = async (input): Promise<ProvisionResult> => {
  const steps: string[] = [];
  const ws = input.target.fabricWorkspaceId;
  // Azure-native DEFAULT (Synapse Spark → Databricks), per
  // .claude/rules/no-fabric-dependency.md. The Fabric notebook backend is
  // strictly opt-in: BOTH LOOM_NOTEBOOK_BACKEND=fabric AND a bound workspace
  // are required. A bound workspace alone NEVER implies Fabric — without the
  // env opt-in we take the Azure-native path, and when no Azure engine is
  // configured we return the honest Azure-side gate (never "bind a Fabric
  // workspace").
  const useFabric = process.env.LOOM_NOTEBOOK_BACKEND === 'fabric' && !!ws;

  if (!useFabric) {
    const fallback = await provisionAzureNative(
      input,
      steps,
    );
    if (fallback) return fallback;
    return {
      status: 'remediation',
      gate: {
        reason: 'No Azure notebook engine configured (no Synapse, no Databricks).',
        remediation:
          'Set LOOM_SYNAPSE_WORKSPACE to import + run as a Synapse Spark notebook, OR set LOOM_DATABRICKS_HOSTNAME to import as a Databricks notebook. (A Fabric notebook backend is opt-in ONLY via LOOM_NOTEBOOK_BACKEND=fabric plus a bound workspace — never required.)',
        link: 'https://learn.microsoft.com/azure/synapse-analytics/spark/apache-spark-development-using-notebooks',
      },
      steps,
    };
  }
  steps.push(`Fabric workspace (opt-in via LOOM_NOTEBOOK_BACKEND=fabric): ${ws}`);

  // #3530 — the opt-in Fabric arm gets the same bootstrap cell as the two
  // Azure-native arms; a notebook that only runs on one backend is not parity.
  const fabricContent = withRequiredLibraryBootstrap(input.content);
  const fabricPkgs = pipPackagesFor(input.content);
  if (fabricPkgs.length) {
    steps.push(`Prepended a session-scoped '%pip install ${fabricPkgs.join(' ')}' bootstrap cell (declared requiredLibraries).`);
  }
  const definition = buildDefinition(fabricContent, input.displayName);
  steps.push(`Built notebook definition with ${(fabricContent as any)?.cells?.length || 0} cells.`);

  try {
    // Idempotency: see if a notebook with the same displayName already
    // lives in the Fabric workspace.  If so, updateDefinition.  Else
    // POST a new one.
    const existing = await listNotebooks(ws);
    const match = existing.find((n) => (n.displayName || '').toLowerCase() === input.displayName.toLowerCase());
    if (match?.id) {
      const refused = await denyForeignObject(input, ws, 'notebook', match.id);
      if (refused) return { ...refused, steps };
      steps.push(`Found existing notebook '${match.displayName}' (${match.id}); updating definition.`);
      await updateNotebookDefinition(ws, match.id, definition);
      steps.push('updateDefinition accepted (long-running).');
      return { status: 'exists', resourceId: match.id, secondaryIds: { fabricWorkspaceId: ws }, steps };
    }
    steps.push('Creating new Fabric notebook…');
    const created = await createFabricObject(input, ws, 'notebook', () => createNotebook(ws, {
      displayName: input.displayName,
      description: `Installed from ${input.appId}`,
      definition,
    }), (a) => ({ id: a?.id }));
    steps.push(`Created notebook ${created.id}.`);
    return { status: 'created', resourceId: created.id, secondaryIds: { fabricWorkspaceId: ws }, steps };
  } catch (e: any) {
    const personal = ownAccountGate(e, steps);
    if (personal) return personal;
    if (e instanceof FabricError && (e.status === 401 || e.status === 403)) {
      return {
        status: 'remediation',
        gate: {
          reason: `Fabric ${e.status}: ${e.message}`,
          remediation:
            fabricHint(e.status) ||
            'The Console UAMI must be added to this Fabric workspace as a Contributor.',
          link: `https://app.fabric.microsoft.com/groups/${ws}/settings`,
        },
        steps,
      };
    }
    return resolveInfraResidual(e, fabricHint((e as any)?.status) || 'Add the Console UAMI to this Fabric workspace as a Contributor (and bind it to a capacity) so it can create the notebook.', { link: `https://app.fabric.microsoft.com/groups/${ws}/settings`, steps });
  }
};
