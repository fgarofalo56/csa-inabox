/**
 * LHDS tenant FHIR base through Front Door (#5495).
 *
 * Defect: the FHIR base `{stamp ingress}/{tenant}/fhir` is the stamp Application Gateway, which presents a Key Vault
 * SELF-SIGNED certificate, so real SMART apps cannot trust it. It is now served by the existing Front Door Premium profile
 * on a dedicated endpoint (trusted certificate), whose only origin is the stamp gateway reached over Private Link, and the
 * gateway public listener is then locked to Front Door.
 *
 * Two methods, stated: (1) compile the bicep with `az bicep build` and read the compiled ARM (a missing `az` FAILS the suite);
 * (2) EXECUTE the shell (scripts/csa-loom/approve-agw-private-endpoints.sh and the deploy-health.yml step scripts) under bash with
 * a stub `az` / `curl`. Nothing here deploys, so nothing here proves a live route, a live Private Link connection or that the
 * NSG deny leaves Private Link traffic alone: that stays "merged, not deployed" until deploy-health has run on dev01.
 *
 * Each test names the value that breaks it (assertion-design.md). LHDS_REPO_ROOT points the suite at a sandbox copy for mutation runs.
 *
 * Run: node --test scripts/ci/__tests__/lhds-afd-fhir.test.mjs
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, mkdirSync, chmodSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const root = process.env.LHDS_REPO_ROOT ?? resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const BICEP = 'platform/fiab/bicep';
const tmp = mkdtempSync(join(tmpdir(), 'lhds-afd-fhir-'));

function compile(rel) {
  const outFile = join(tmp, rel.replace(/[\\/]/g, '_') + '.json');
  const r = spawnSync('az', ['bicep', 'build', '--file', resolve(root, rel), '--outfile', outFile], { encoding: 'utf8', shell: process.platform === 'win32' });
  assert.equal(r.status, 0, `az bicep build ${rel} failed (guard cannot run): ${r.stderr}`);
  return JSON.parse(readFileSync(outFile, 'utf8'));
}
const resourcesOf = (arm) => (Array.isArray(arm.resources) ? arm.resources : Object.values(arm.resources));
const ofType = (arm, t) => resourcesOf(arm).filter((r) => r.type === t);

const fhir = compile(`${BICEP}/modules/health/afd-fhir.bicep`);
const issuer = compile(`${BICEP}/modules/health/afd-issuer.bicep`);
const ingress = compile(`${BICEP}/modules/health/ingress.bicep`);
const network = compile(`${BICEP}/modules/health/network.bicep`);
const health = compile(`${BICEP}/health.bicep`);
rmSync(tmp, { recursive: true, force: true });

const read = (rel) => readFileSync(resolve(root, rel), 'utf8').replace(/\r\n/g, '\n');

// Front Door pattern semantics (Learn, "Routing rules"): '/x/*' matches /x/ and anything under it; a path matching no pattern gets 404.
const afdMatches = (patterns, path) => patterns.some((pt) => (pt.endsWith('/*') ? path.startsWith(pt.slice(0, -1)) : path === pt));

// ── afd-fhir.bicep ───────────────────────────────────────────────────────────

test('route: ONE route, exactly /*, HTTP to the origin, HTTPS from the client (breaks on /{tenant}/fhir/*, a second route, HttpsOnly, or Http client protocol)', () => {
  const routes = ofType(fhir, 'Microsoft.Cdn/profiles/afdEndpoints/routes');
  // Breaks on a per-tenant route (tenant sprawl in Front Door, decision 4).
  assert.equal(routes.length, 1, 'exactly one route for all tenants');
  const p = routes[0].properties;
  // '/{tenant}/fhir/*' is not expressible (a wildcard is valid only at the END of a path, Learn front-door-route-matching):
  // a pattern with a wildcard mid-path would be rejected by Front Door, and a literal one would match nothing.
  assert.deepEqual(p.patternsToMatch, ['/*']);
  assert.equal(afdMatches(p.patternsToMatch, '/acme-health/fhir/Patient/1'), true, 'a tenant FHIR path must be served');
  // Breaks if 'HttpsOnly': Front Door refuses a self-signed origin certificate and cannot take a custom root, so the origin leg is HTTP
  // inside Private Link (operator decision 2026-11-29). HttpsOnly would answer 502 on every request.
  assert.equal(p.forwardingProtocol, 'HttpOnly');
  // Breaks if Http is added: PHI would be accepted over clear text from the client.
  assert.deepEqual(p.supportedProtocols, ['Https']);
  assert.equal(p.httpsRedirect, 'Enabled');
});

test('endpoint is DEDICATED (lhds-fhir-*), distinct from the issuer endpoint, and the profile is referenced, not declared', () => {
  assert.equal(ofType(fhir, 'Microsoft.Cdn/profiles').length, 0, 'the profile must be an existing reference');
  assert.match(String(fhir.variables.endpointName), /lhds-fhir-/);
  assert.match(String(issuer.variables.endpointName), /lhds-auth-/);
  // Breaks if the FHIR module reuses the issuer endpoint or route names: a second writer on the issuer's resources.
  assert.doesNotMatch(JSON.stringify(fhir), /lhds-auth-|lhds-cp-origin|waflhdsauth/);
});

test('origin: Private Link to the Application Gateway ITSELF, on its frontend IP configuration, HTTP port = the listener, host header = the endpoint', () => {
  const [o] = ofType(fhir, 'Microsoft.Cdn/profiles/originGroups/origins');
  assert.ok(o, 'no origin');
  const pl = o.properties.sharedPrivateLinkResource;
  // Breaks if the target is not the gateway id (Front Door would raise the connection on another resource), or the groupId is not the
  // frontend IP configuration name (Learn: "SharedPrivateLinkResourceGroupId is the name of the Azure Application Gateway frontend IP configuration").
  assert.equal(pl.privateLink.id, "[parameters('gatewayId')]");
  assert.equal(pl.groupId, "[parameters('gatewayFrontendName')]");
  assert.equal(pl.privateLinkLocation, "[parameters('gatewayLocation')]");
  // Breaks if httpPort is left at 80: the gateway's port 80 listener only redirects to https, so Front Door would follow a redirect to a self-signed host.
  assert.equal(o.properties.httpPort, "[parameters('gatewayHttpPort')]");
  // The router forwards X-Forwarded-Host from X-Original-Host: it must be the host the CLIENT used, not the stamp FQDN.
  assert.match(String(o.properties.originHostHeader), /afdEndpoints.*hostName|reference\(/);
  assert.notEqual(o.properties.originHostHeader, "[parameters('originHostName')]");
});

test('health probe: plain HTTP GET /healthz, the one location the edge router answers 200 without data (read from edge-router-nginx.conf)', () => {
  const [g] = ofType(fhir, 'Microsoft.Cdn/profiles/originGroups');
  const conf = read(`${BICEP}/modules/health/edge-router-nginx.conf`);
  // Breaks if the probe path drifts from the router's own liveness location or the probe is HTTPS (the origin has no TLS).
  assert.equal(g.properties.healthProbeSettings.probePath, '/healthz');
  assert.equal(g.properties.healthProbeSettings.probeProtocol, 'Http');
  assert.match(conf, /location = \/healthz \{[^}]*return 200/s, 'the router no longer answers /healthz 200');
});

test('what "/*" exposes through the gateway: the router answers 404 to everything except /healthz and /{tenant}/fhir (so no other path is served)', () => {
  const conf = read(`${BICEP}/modules/health/edge-router-nginx.conf`);
  // Breaks if the router's catch-all stops being a 404: '/*' on this endpoint would then publish whatever it forwards.
  assert.match(conf, /location \/ \{[^}]*return 404/s);
  const locations = [...conf.matchAll(/^\s*location\s+(?:~\s+)?(?:= )?("[^"]+"|\S+)\s*\{/gm)].map((m) => m[1]);
  // Breaks on a NEW router location: it becomes reachable through Front Door and must be reviewed against this endpoint.
  assert.deepEqual(locations.map((l) => l.replace(/^"|"$/g, '')).filter((l) => !l.startsWith('@')), [
    '/healthz',
    '^/(?<tenant>[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9]))/fhir/\\.well-known/smart-configuration$',
    '^/(?<tenant>[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9]))/fhir(?<rest>/.*)?$',
    '/',
  ]);
});

test('WAF: a DEDICATED policy (not the issuer one), Prevention, DRS 2.1, NO exclusions and NO Bot Manager, attached to this endpoint only', () => {
  const [waf] = ofType(fhir, 'Microsoft.Network/FrontDoorWebApplicationFirewallPolicies');
  const [issuerWaf] = ofType(issuer, 'Microsoft.Network/FrontDoorWebApplicationFirewallPolicies');
  assert.ok(waf, 'the module must declare its own WAF policy');
  // Breaks if the name collides with the issuer policy (#5419: a WAF policy can sit in ONE security policy per profile).
  assert.match(String(waf.name), /^\[format\('waflhdsfhir\{0\}'/);
  assert.notEqual(String(waf.name).split("'")[1], String(issuerWaf.name).split("'")[1]);
  assert.equal(waf.properties.policySettings.mode, 'Prevention', 'Detection would log and block nothing');
  assert.equal(waf.properties.policySettings.enabledState, 'Enabled');
  const sets = waf.properties.managedRules.managedRuleSets;
  assert.ok(sets.some((s) => s.ruleSetType === 'Microsoft_DefaultRuleSet' && s.ruleSetVersion === '2.1'), 'DRS 2.1 missing (positive control)');
  assert.equal(sets.some((s) => /BotManager/i.test(s.ruleSetType)), false);
  // Breaks on ANY ruleGroupOverrides / exclusions: none is added for a hit nobody has measured on this policy (decision 2).
  for (const s of sets) {
    assert.equal(s.ruleGroupOverrides, undefined, 'an override was added without a measured hit');
    assert.equal(s.exclusions, undefined);
  }
  const [sp] = ofType(fhir, 'Microsoft.Cdn/profiles/securityPolicies');
  const [issuerSp] = ofType(issuer, 'Microsoft.Cdn/profiles/securityPolicies');
  assert.match(String(sp.name), /lhds-fhir-waf-policy/);
  assert.notEqual(String(sp.name), String(issuerSp.name));
  assert.match(String(sp.properties.parameters.wafPolicy.id), /waflhdsfhir/);
  assert.equal(Object.hasOwn(fhir.parameters, 'wafPolicyId'), false, 'a wafPolicyId input would let another policy back in');
  assert.equal(sp.properties.parameters.associations.length, 1);
  assert.match(JSON.stringify(sp.properties.parameters.associations[0].domains), /afdEndpoints/);
});

// ── ingress.bicep / network.bicep ────────────────────────────────────────────

test('gateway: Private Link configuration on the PUBLIC frontend, a plain HTTP listener on a non-80/443 port, same WAF policy, same backend', () => {
  const [gw] = ofType(ingress, 'Microsoft.Network/applicationGateways');
  // Breaks if the configuration is not attached to the frontend the origin names: Front Door could not connect.
  assert.match(JSON.stringify(gw.properties), /privateLinkConfiguration.*privateLinkConfigurations/);
  assert.match(String(gw.properties), /if\(parameters\('frontDoorPrivateLinkEnabled'\), createObject\('privateLinkConfigurations', variables\('privateLinkConfigurations'\)\), createObject\(\)\)/);
  const plc = JSON.stringify(ingress.variables.privateLinkConfigurations);
  assert.match(plc, /privateLinkSubnetId/, 'the configuration must use the dedicated Private Link subnet input');
  assert.doesNotMatch(plc, /agwSubnetId/, 'Learn: the Private Link subnet cannot be the gateway subnet');
  assert.match(plc, /Dynamic/, 'Learn: static allocation is not supported');
  // Breaks if the Front Door listener is HTTPS (Front Door cannot trust the self-signed certificate) or shares port 80 (the redirect listener).
  const listeners = JSON.stringify(ingress.variables.httpListeners);
  assert.match(listeners, /listener-fd.*?'protocol', 'Http'/);
  const portParam = ingress.parameters.frontDoorListenerPort;
  assert.equal(portParam.defaultValue, 8080);
  assert.ok(portParam.minValue >= 1024, 'the Front Door port must never be 80 or 443');
  assert.match(JSON.stringify(ingress.variables.frontendPorts), /port-fd/);
  // The rule must reuse the SAME backend pool and settings as the HTTPS rule (the router), at a priority that does not collide (100, 110).
  const rules = JSON.stringify(ingress.variables.routingRules);
  assert.match(rules, /rule-fd-backend.*?'priority', 120.*?listener-fd.*?ingress-ilb.*?ingress-http/);
  assert.equal(ingress.outputs.privateLinkFrontendName.value.includes("variables('feName')"), true);
  assert.equal(ingress.variables.feName, 'fe-public');
});

test('NSG: the Internet allow for 80/443 is in the UNLOCKED arm only; the locked arm denies Internet; GatewayManager and AzureLoadBalancer are in the always arm', () => {
  const nsg = ofType(network, 'Microsoft.Network/networkSecurityGroups')[0];
  const rules = JSON.stringify(nsg.properties.securityRules);
  const sel = rules.indexOf("if(parameters('publicListenerLocked')");
  assert.ok(sel > 0, 'the rule set must branch on publicListenerLocked');
  const always = rules.slice(0, sel);
  const lockedArm = rules.slice(sel, rules.indexOf('allow-https-http-inbound'));
  const unlockedArm = rules.slice(rules.indexOf('allow-https-http-inbound'));
  // Breaks if the Internet allow moves into the always arm (the lock would then lock nothing).
  assert.equal(always.includes('allow-https-http-inbound'), false);
  assert.equal(always.includes('deny-internet-inbound'), false);
  // Breaks if either rule App Gateway v2 requires is dropped or made conditional (the gateway management plane would fail).
  assert.match(always, /allow-gateway-manager.*'GatewayManager'.*65200-65535/);
  assert.match(always, /allow-azure-load-balancer.*'AzureLoadBalancer'/);
  // Breaks if the locked arm stops denying Internet inbound, or drops the priority above the allows.
  assert.match(lockedArm, /deny-internet-inbound.*'priority', 4000.*'access', 'Deny'.*'sourceAddressPrefix', 'Internet'/);
  assert.match(unlockedArm, /allow-https-http-inbound.*'Internet'.*'80', '443'/);
  assert.equal(unlockedArm.includes('deny-internet-inbound'), false);
  assert.equal(network.parameters.publicListenerLocked.defaultValue, false, 'a default of true would lock before Front Door is verified');
});

test('network: the Private Link subnet is dedicated, not the gateway prefix, with Private Link service policies Disabled, and only when Front Door Private Link is on', () => {
  const sn = ofType(network, 'Microsoft.Network/virtualNetworks/subnets').find((s) => /snet-agw-pl/.test(String(s.name)));
  assert.ok(sn, 'no snet-agw-pl');
  // Breaks if the policy is left enabled (Learn: Private Link service creation fails on the subnet) or the subnet shares the gateway prefix.
  assert.equal(sn.properties.privateLinkServiceNetworkPolicies, 'Disabled');
  assert.equal(sn.properties.addressPrefix, "[variables('agwPlPrefix')]");
  assert.match(String(network.variables.agwPlPrefix), /, 24, 9\)/);
  assert.match(String(network.variables.agwPrefix), /, 24, 6\)/);
  assert.equal(sn.condition, "[parameters('frontDoorPrivateLinkEnabled')]");
  assert.equal(network.parameters.frontDoorPrivateLinkEnabled.defaultValue, false, 'a stamp without Front Door must keep its VNet unchanged');
});

// ── health.bicep wiring ──────────────────────────────────────────────────────

const deployments = ofType(health, 'Microsoft.Resources/deployments');
const dep = (prefix) => deployments.find((d) => String(d.name).startsWith(`[format('${prefix}`));

test('AS host: the control plane gets the Front Door FHIR host as authFhirBaseUrl AND the SAME expression as stampBaseUrl (token aud == engine base, decision 13)', () => {
  const cp = dep('lhds-control-plane-');
  const authBase = JSON.stringify(cp.properties.parameters.authFhirBaseUrl);
  const stampBase = JSON.stringify(cp.properties.parameters.stampBaseUrl);
  // Breaks if the Front Door arm is dropped (the AS keeps naming the self-signed stamp host: the defect), if the stamp-ingress fallback
  // is dropped (IL5 / DoD would get an empty base), or if the explicit override stops winning.
  assert.match(authBase, /tryGet\(parameters\('controlPlaneConfig'\), 'authFhirBaseUrl'\)/);
  assert.match(authBase, /variables\('fdFhirDeploy'\)/);
  assert.match(authBase, /lhds-afd-fhir-.*outputs\.fhirEdgeBaseUrl/);
  assert.match(authBase, /ingressPublicFqdn/, 'the stamp-ingress fallback arm is gone');
  // Breaks if the engine's pinned server address is computed separately again: then aud and the engine base can differ and the PDP refuses every token.
  assert.equal(stampBase, authBase);
  assert.ok(JSON.stringify(cp.dependsOn).includes('lhds-afd-fhir-'), 'the control plane must be ordered after the FHIR endpoint (it needs the host at creation)');
});

test('the Front Door FHIR module deploys on the profile resource group, gated on fdFhirDeploy, after the stamp, and the stamp is told from INPUTS only', () => {
  const fe = dep('lhds-afd-fhir-');
  assert.equal(fe.condition, "[variables('fdFhirDeploy')]");
  assert.equal(fe.resourceGroup, "[variables('fdResourceGroup')]");
  assert.ok(JSON.stringify(fe.properties.parameters.gatewayId).includes('ingressGatewayId'), 'origin must be the stamp gateway id');
  assert.ok(JSON.stringify(fe.properties.parameters.gatewayFrontendName).includes('ingressFrontendName'));
  assert.ok(JSON.stringify(fe.properties.parameters.gatewayHttpPort).includes('ingressFrontDoorPort'));
  const stamp = dep('lhds-stamp-');
  // Breaks if the stamp's flag reads a module output (a cycle: the stamp would wait on a module that waits on the stamp).
  assert.equal(stamp.properties.parameters.frontDoorPrivateLinkEnabled.value, "[variables('fdFhirDeploy')]");
  // Breaks if the lock flag is not gated on the route actually being deployed (a lock with no Front Door path would cut the only path).
  assert.equal(stamp.properties.parameters.publicListenerLocked.value, "[and(variables('fdFhirDeploy'), parameters('publicListenerLocked'))]");
  assert.equal(health.parameters.publicListenerLocked.defaultValue, false);
});

test('cloud parity: the branch has NO boundary term, so Commercial and GCC-High both take it; IL5 / DoD (no profile) fall back and say why', () => {
  // Breaks if a boundary comparison is added to the gate (a boundary would silently get no Front Door route).
  assert.doesNotMatch(String(health.variables.fdFhirDeploy), /oundary/);
  assert.match(String(health.variables.fdFhirDeploy), /empty\(variables\('fdProfileName'\)\)/);
  const state = JSON.stringify(health.outputs.healthFhirEdgeState);
  assert.match(state, /IL5 and DoD have none/);
  assert.match(state, /self-signed certificate \(supported-in-code, warning\)/);
  // The two offered boundaries both resolve the profile in the workflow, whichever cloud it runs in.
  const wf = read('.github/workflows/deploy-health.yml');
  assert.match(wf, /Commercial\) PF=.*commercial-health\.bicepparam/);
  assert.match(wf, /GCC-High\) {3}PF=.*gcc-high-health\.bicepparam/);
  const il5 = read(`${BICEP}/health-params/il5-health.bicepparam`);
  assert.doesNotMatch(il5, /frontDoor/, 'IL5 params must not carry a Front Door profile (no Front Door in that boundary)');
});

test('aks guard: a hand-set frontDoor on the aks control plane deploys NO FHIR route and NO lock (a lock would close the stamp-ingress /auth issuer), and says why', () => {
  // Breaks if the cpPlatform term is dropped from fdFhirDeploy: the lock flag would reach the stamp on aks.
  assert.match(String(health.variables.fdFhirDeploy), /equals\(variables\('cpPlatform'\), 'containerApps'\)/);
  const state = JSON.stringify(health.outputs.healthFhirEdgeState);
  assert.match(state, /control plane runs on aks.*public listener is NOT locked/s);
  // The stamp lock flag is derived from the guarded variable (positive control that the guard reaches the lock).
  assert.equal(dep('lhds-stamp-').properties.parameters.publicListenerLocked.value, "[and(variables('fdFhirDeploy'), parameters('publicListenerLocked'))]");
});

// ── approve-agw-private-endpoints.sh, executed ───────────────────────────────

const GW = '/subscriptions/00000000-0000-4000-8000-000000000000/resourceGroups/rg-csa-loom-health-dev01-centralus/providers/Microsoft.Network/applicationGateways/agw-lhds-dev01';
const FD_DESC = 'Front Door Premium -> stamp Application Gateway (LHDS tenant FHIR base)';
// Front Door's managed private endpoint (shape MEASURED 2026-11-29 on a live Front Door -> Container Apps connection): a Microsoft-owned
// subscription, resource group eafd-<...>, privateEndpoints/<guid>. A spoofer's endpoint lives in a subscription of their own.
const FD_PE = '/subscriptions/11111111-1111-4111-8111-111111111111/resourceGroups/eafd-Prod-centralus/providers/Microsoft.Network/privateEndpoints/e809765e-d6e6-4f2c-8ed3-cd93428f60df';
const EVIL_PE = '/subscriptions/22222222-2222-4222-8222-222222222222/resourceGroups/rg-attacker/providers/Microsoft.Network/privateEndpoints/pe-evil';
const conn = (name, status, description, pe = FD_PE) => ({ id: `${GW}/privateEndpointConnections/${name}`, name, privateEndpoint: { id: pe }, privateLinkServiceConnectionState: { status, description } });

function runScript(path, args, { az = 'exit 0', curl = null, env = {}, files = {}, scriptBody = null } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'lhds-afd-fhir-run-'));
  const d = dir.replace(/\\/g, '/');
  mkdirSync(join(dir, 'temp'));
  mkdirSync(join(dir, 'bin'));
  for (const [k, v] of Object.entries(files)) writeFileSync(join(dir, k), v);
  const stub = (name, body) => { writeFileSync(join(dir, 'bin', name), `#!/bin/bash\n${body}\n`); chmodSync(join(dir, 'bin', name), 0o755); };
  stub('az', `echo "$*" >> "${d}/az-calls.log"\n${az}`);
  stub('sleep', 'exit 0');
  if (curl) stub('curl', curl);
  writeFileSync(join(dir, 'out.txt'), '');
  let target = path;
  if (scriptBody !== null) { target = join(dir, 'step.sh'); writeFileSync(target, scriptBody); }
  const r = spawnSync('bash', [target, ...args], {
    cwd: dir,
    encoding: 'utf8',
    env: { ...process.env, MSYS_NO_PATHCONV: '1', VERIFY_ATTEMPTS: '3', PATH: `${d}/bin:${process.env.PATH}`, GITHUB_OUTPUT: `${d}/out.txt`, GITHUB_STEP_SUMMARY: `${d}/summary.md`, ...env },
  });
  const rd = (f) => { try { return readFileSync(join(dir, f), 'utf8'); } catch { return ''; } };
  const result = { ...r, out: `${r.stdout}\n${r.stderr}`, outputs: rd('out.txt'), calls: rd('az-calls.log') };
  rmSync(dir, { recursive: true, force: true });
  return result;
}
const APPROVE_SH = resolve(root, 'scripts/csa-loom/approve-agw-private-endpoints.sh');
// A stateful az stub: the list answers `before` until an `approve` call is made, then `after`.
const azList = (before, after = before) => `
case "$*" in
  "network private-endpoint-connection list"*) if grep -q '^network private-endpoint-connection approve' "$(dirname "$0")/../az-calls.log"; then echo '${JSON.stringify(after)}'; else echo '${JSON.stringify(before)}'; fi ;;
  "network private-endpoint-connection approve"*) exit 0 ;;
  *) echo "unexpected az call: $*" >&2; exit 9 ;;
esac`;
const approveArgs = ['--gateway-id', GW, '--timeout-seconds', '1', '--interval-seconds', '0'];

test('approve script: a Pending Front Door connection is approved by id, and success is the READ-BACK showing Approved', () => {
  const r = runScript(APPROVE_SH, [...approveArgs, '--require-one'], { az: azList([conn('c1', 'Pending', FD_DESC)], [conn('c1', 'Approved', FD_DESC)]) });
  assert.equal(r.status, 0, r.out);
  // Breaks if approve is not called with the connection's id (nothing approved) or the list is not read with the documented type.
  assert.match(r.calls, /network private-endpoint-connection approve --id \/subscriptions\/.*\/privateEndpointConnections\/c1/);
  assert.match(r.calls, /--type Microsoft\.Network\/applicationgateways/);
  assert.match(r.out, /is Approved/);
});

test('approve script: a SPOOFED description on a non-Front-Door private endpoint id is never approved, only logged as skipped', () => {
  // The spoof carries the EXACT Front Door request message. Breaks (goes RED) if approval is keyed on the description again:
  // an approve call for 'evil' would appear. The real connection beside it must still be approved (positive control).
  const r = runScript(APPROVE_SH, [...approveArgs, '--require-one'], { az: azList(
    [conn('evil', 'Pending', FD_DESC, EVIL_PE), conn('c1', 'Pending', FD_DESC)],
    [conn('evil', 'Pending', FD_DESC, EVIL_PE), conn('c1', 'Approved', FD_DESC)]) });
  assert.equal(r.status, 0, r.out);
  const approves = r.calls.split('\n').filter((l) => l.includes('private-endpoint-connection approve'));
  assert.equal(approves.length, 1, `exactly one approve call expected, got: ${approves.join(' | ')}`);
  assert.match(approves[0], /privateEndpointConnections\/c1/);
  assert.doesNotMatch(r.calls, /approve --id [^\n]*evil/);
  assert.match(r.out, /SKIPPED, left Pending.*evil/s);
  // Only the spoof present: nothing is approved and --require-one fails (no real Front Door connection ever appeared).
  const only = runScript(APPROVE_SH, [...approveArgs, '--require-one'], { az: azList([conn('evil', 'Pending', FD_DESC, EVIL_PE)]) });
  assert.equal(only.status, 2, only.out);
  assert.doesNotMatch(only.calls, /approve --id/);
  // The right id shape without the marker is not Front Door's request either.
  const noMsg = runScript(APPROVE_SH, [...approveArgs, '--require-one'], { az: azList([conn('x', 'Pending', 'please approve me')]) });
  assert.equal(noMsg.status, 2, noMsg.out);
  assert.doesNotMatch(noMsg.calls, /approve --id/);
});

test('approve script: an unreadable list is an UNKNOWN exit 1, never "nothing pending"; zero connections with --require-one is exit 2, without it exit 0', () => {
  const bad = runScript(APPROVE_SH, approveArgs, { az: `echo 'AuthorizationFailed: no read on privateEndpointConnections' >&2; exit 1` });
  assert.equal(bad.status, 1, bad.out);
  assert.match(bad.out, /UNKNOWN/);
  assert.doesNotMatch(bad.out, /nothing to approve/, 'R7: a failed read must not read as an empty list');
  const none = runScript(APPROVE_SH, [...approveArgs, '--require-one'], { az: azList([]) });
  assert.equal(none.status, 2, none.out);
  assert.match(none.out, /NO Front Door private-endpoint connection appeared/);
  const optional = runScript(APPROVE_SH, approveArgs, { az: azList([]) });
  assert.equal(optional.status, 0, optional.out);
});

test('approve script: an approve call that succeeds but leaves the connection Pending FAILS (the call exit is not the verdict)', () => {
  const r = runScript(APPROVE_SH, approveArgs, { az: azList([conn('c1', 'Pending', FD_DESC)], [conn('c1', 'Pending', FD_DESC)]) });
  assert.notEqual(r.status, 0, r.out);
  assert.match(r.out, /read-back .* never showed one Approved/);
});

test('approve script: refuses an id that is not an Application Gateway (exit 3) instead of reading a wrong list', () => {
  const r = runScript(APPROVE_SH, ['--gateway-id', '/subscriptions/s/resourceGroups/r/providers/Microsoft.App/managedEnvironments/cae'], { az: 'exit 9' });
  assert.equal(r.status, 3, r.out);
  assert.equal(r.calls, '', 'az must not be called with a wrong resource type');
});

// ── deploy-health.yml steps, executed ────────────────────────────────────────

const wfText = read('.github/workflows/deploy-health.yml');
function stepScript(name) {
  const start = wfText.indexOf(`- name: ${name}\n`);
  assert.ok(start >= 0, `step ${name} not found`);
  const rest = wfText.slice(start + 1);
  const next = rest.search(/\n {6}- name: |\n {6}# /);
  const block = next < 0 ? rest : rest.slice(0, next);
  const m = block.match(/\n {8}run: \|\n([\s\S]*)$/);
  assert.ok(m, `step ${name} has no run block`);
  return { script: m[1].split('\n').map((l) => l.replace(/^ {10}/, '')).join('\n'), block };
}
const runStep = (name, opts) => runScript(null, [], { ...opts, scriptBody: stepScript(name).script });

const LOCKSTATE = 'Read the stamp public-listener lock state';
const paramsJson = JSON.stringify({ parametersJson: JSON.stringify({ parameters: { boundary: { value: 'Commercial' }, location: { value: 'centralus' }, healthConfig: { value: { stampName: 'dev01' } } } }) });
const lockAz = ({ exists = 'true', nsg }) => `
case "$*" in
  "group exists"*) echo ${exists} ;;
  "network nsg show"*) ${nsg} ;;
  *) echo "unexpected az call: $*" >&2; exit 9 ;;
esac`;
const lockFiles = { 'temp/params.json': paramsJson };

test('lock state: reads LOCKED from the estate (deny rule present) so a redeploy keeps the lock; OPEN when only the allow rule exists; greenfield is unlocked', () => {
  const locked = runStep(LOCKSTATE, { az: lockAz({ nsg: `echo '["allow-gateway-manager","allow-azure-load-balancer","deny-internet-inbound"]'` }), files: lockFiles, env: { FHIR_FD: 'true', UNLOCK: 'false' } });
  assert.equal(locked.status, 0, locked.out);
  // Breaks if the deny rule name is not the one network.bicep creates: a locked estate would read as open and the next deploy would re-open it.
  assert.ok(locked.outputs.split('\n').includes('locked=true'), locked.outputs);
  const open = runStep(LOCKSTATE, { az: lockAz({ nsg: `echo '["allow-gateway-manager","allow-https-http-inbound","allow-azure-load-balancer"]'` }), files: lockFiles, env: { FHIR_FD: 'true', UNLOCK: 'false' } });
  assert.ok(open.outputs.split('\n').includes('locked=false'), open.outputs);
  const green = runStep(LOCKSTATE, { az: lockAz({ exists: 'false', nsg: 'exit 9' }), files: lockFiles, env: { FHIR_FD: 'true', UNLOCK: 'false' } });
  assert.equal(green.status, 0, green.out);
  assert.ok(green.outputs.split('\n').includes('locked=false'));
  assert.doesNotMatch(green.calls, /nsg show/, 'no NSG read on a stamp that does not exist');
  // The NSG rule names read here must be the ones the bicep emits (a typo on either side makes the lock unreadable).
  const nsgText = read(`${BICEP}/modules/health/network.bicep`);
  assert.match(nsgText, /name: 'deny-internet-inbound'/);
  assert.match(nsgText, /name: 'allow-https-http-inbound'/);
});

test('lock state: an NSG that cannot be read is an UNKNOWN that stops the run; so is one with neither rule; unlock input forces unlocked with a warning', () => {
  const denied = runStep(LOCKSTATE, { az: lockAz({ nsg: `echo 'AuthorizationFailed' >&2; exit 1` }), files: lockFiles, env: { FHIR_FD: 'true', UNLOCK: 'false' } });
  // Breaks if a read failure defaults to either answer (R6/R7): unlocked would re-open a locked gateway, locked could skip a needed rule.
  assert.notEqual(denied.status, 0);
  assert.match(denied.out, /lock state is UNKNOWN/);
  assert.equal(denied.outputs.includes('locked='), false, 'no verdict may be written on an unreadable NSG');
  const neither = runStep(LOCKSTATE, { az: lockAz({ nsg: `echo '["allow-gateway-manager"]'` }), files: lockFiles, env: { FHIR_FD: 'true', UNLOCK: 'false' } });
  assert.notEqual(neither.status, 0);
  assert.match(neither.out, /cannot be classified/);
  const unlock = runStep(LOCKSTATE, { az: 'exit 9', files: lockFiles, env: { FHIR_FD: 'true', UNLOCK: 'true' } });
  assert.equal(unlock.status, 0, unlock.out);
  assert.ok(unlock.outputs.split('\n').includes('locked=false'));
  assert.match(unlock.out, /::warning::unlock_public_listener=true/);
  assert.equal(unlock.calls, '', 'the unlock input must not read the estate');
});

const FHIRVERIFY = 'Verify the FHIR base through Front Door';
const fdOutputs = (extra = {}) => JSON.stringify({
  healthFhirEdgeState: { value: { viaFrontDoor: true, frontDoorEndpointHost: 'lhds-fhir-dev01.z01.azurefd.net' } },
  healthEdgeState: { value: { deployed: true } },
  healthStamp: { value: { ingressPublicFqdn: 'lhds-dev01-abc.centralus.cloudapp.azure.com', ingressGatewayId: GW } },
  ...extra,
});
// curl stub: -o body, status per URL. `fd` answers the Front Door host, `neg` the control-plane path, `pub` the stamp FQDN (000 + exit 28 = no TCP answer).
const curlFor = ({ fdCode = 200, fdBody = 'ok', neg = 404, pub = '000' }) => `
OUT=""; URL=""
while [ $# -gt 0 ]; do case "$1" in -o) OUT="$2"; shift 2 ;; http*) URL="$1"; shift ;; *) shift ;; esac; done
case "$URL" in
  https://lhds-fhir-dev01.z01.azurefd.net/healthz) [ "$OUT" != /dev/null ] && printf '%s' '${fdBody}' > "$OUT"; printf '%s' ${fdCode} ;;
  https://lhds-fhir-dev01.z01.azurefd.net/api/health/tenants) printf '%s' ${neg} ;;
  http://lhds-dev01-abc*|https://lhds-dev01-abc*) printf '%s' ${pub}; [ "${pub}" = 000 ] && exit 28; exit 0 ;;
  *) echo "unexpected curl: $URL" >&2; exit 9 ;;
esac`;

test('fhir verify: 200 with body "ok" through Front Door and a 404 negative control passes; verified=true is the only thing the lock keys on', () => {
  const r = runStep(FHIRVERIFY, { curl: curlFor({}), files: { 'temp/outputs.json': fdOutputs() } });
  assert.equal(r.status, 0, r.out);
  assert.ok(r.outputs.split('\n').includes('verified=true'));
  assert.match(r.out, /FHIR base verified through Front Door/);
});

test('fhir verify: FAILS CLOSED (verified=false, exit 1) on a persistent 404, on 200 with the wrong body, and when the control plane API answers on this host', () => {
  // 404 forever = a route that never propagated or a dead origin. Breaks if a timeout passes instead of failing.
  const dead = runStep(FHIRVERIFY, { curl: curlFor({ fdCode: 404, fdBody: '' }), files: { 'temp/outputs.json': fdOutputs() } });
  assert.notEqual(dead.status, 0);
  assert.ok(dead.outputs.split('\n').includes('verified=false'));
  assert.match(dead.out, /did not answer 200 with body 'ok'.*NOT locked/s);
  // Front Door's own 200 page (or any proxy answering 200) is not the router: the body must be exactly "ok".
  const wrong = runStep(FHIRVERIFY, { curl: curlFor({ fdCode: 200, fdBody: '<html>welcome</html>' }), files: { 'temp/outputs.json': fdOutputs() } });
  assert.notEqual(wrong.status, 0, '200 with a different body must not verify');
  // Negative control: 401 is what the control plane itself answers to /api/health/*.
  const widened = runStep(FHIRVERIFY, { curl: curlFor({ neg: 401 }), files: { 'temp/outputs.json': fdOutputs() } });
  assert.notEqual(widened.status, 0);
  assert.match(widened.out, /NEGATIVE CONTROL FAILED/);
  assert.ok(widened.outputs.split('\n').includes('verified=false'));
});

test('fhir verify: a run whose router was not deployed does not verify and does not lock (exit 0 with a warning, verified=false)', () => {
  const r = runStep(FHIRVERIFY, { curl: curlFor({}), files: { 'temp/outputs.json': fdOutputs({ healthEdgeState: { value: { deployed: false, reason: 'PDP not deployed' } } }) } });
  assert.equal(r.status, 0, r.out);
  assert.ok(r.outputs.split('\n').includes('verified=false'));
  assert.doesNotMatch(r.outputs, /verified=true/);
  assert.match(r.out, /NOT locked/);
});

const LOCKVERIFY = 'Verify the public gateway is closed and Front Door still serves';

test('lock verify: passes only when Front Door STILL answers and the public gateway gives NO TCP answer on 80 and 443', () => {
  const files = { 'temp/outputs.json': fdOutputs() };
  const ok = runStep(LOCKVERIFY, { curl: curlFor({}), files });
  assert.equal(ok.status, 0, ok.out);
  assert.match(ok.out, /Public gateway closed/);
  // The gateway still answering 200 from the Internet = a path around the Front Door WAF. Breaks if an answer is not a failure.
  const open = runStep(LOCKVERIFY, { curl: curlFor({ pub: 200 }), files });
  assert.notEqual(open.status, 0);
  assert.match(open.out, /WITHOUT the Front Door WAF/);
  // An answer on only ONE of the two ports is still open.
  const noFd = runStep(LOCKVERIFY, { curl: curlFor({ fdCode: 502, fdBody: '' }), files });
  assert.notEqual(noFd.status, 0);
  assert.match(noFd.out, /The lock may have cut the Front Door path/);
});

test('ordering and gating: the lock runs only after a verified Front Door read; the three earlier deployments pass the READ lock state, never a literal true', () => {
  const idx = (n) => wfText.indexOf(`- name: ${n}\n`);
  const order = ['Read the stamp public-listener lock state', 'Bicep what-if', 'Deploy health.bicep', 'Approve the Front Door private-endpoint connection on the stamp Application Gateway',
    'Apply the stamp FHIR edge router manifest (az aks command invoke)', FHIRVERIFY, 'Deploy health.bicep phase 3 (lock the public listener to Front Door)', LOCKVERIFY].map(idx);
  assert.ok(order.every((i) => i > 0), `a step is missing: ${order}`);
  // Breaks if the lock is moved before the router apply / the Front Door read (it could cut the only working path).
  assert.deepEqual([...order].sort((a, b) => a - b), order, 'steps are out of order');
  const lock = stepScript('Deploy health.bicep phase 3 (lock the public listener to Front Door)');
  assert.match(lock.block, /steps\.fhirverify\.outputs\.verified == 'true'/);
  assert.match(lock.block, /publicListenerLocked=true/);
  assert.match(lock.block, /inputs\.unlock_public_listener != true/);
  for (const name of ['Bicep what-if', 'Deploy health.bicep', 'Deploy health.bicep phase 2 (TLS listener on the issued certificate, stamp PDP)']) {
    const { script, block } = stepScript(name);
    // Breaks if an earlier deployment hard-codes true (locks before verification) or false (re-opens a locked estate).
    assert.match(script, /publicListenerLocked="\$\{LOCKED:-false\}"/, name);
    assert.match(block, /LOCKED: \$\{\{ steps\.lockstate\.outputs\.locked \}\}/, name);
    assert.doesNotMatch(script, /publicListenerLocked=(true|false)\b/, name);
  }
  // The certificate check dials the Internet path the lock closes: it must be skipped on a locked stamp.
  assert.match(stepScript('Verify the ingress presents the issued certificate').block, /steps\.lockstate\.outputs\.locked != 'true'/);
  // No discarded results in the new steps (R6/R7).
  for (const name of [LOCKSTATE, FHIRVERIFY, LOCKVERIFY, 'Approve the Front Door private-endpoint connection on the stamp Application Gateway']) {
    assert.doesNotMatch(stepScript(name).block, /\|\| true|continue-on-error/, name);
  }
});

// ── #5560: the Front Door FHIR path is OFF by default ────────────────────────
// The subscription registers EnableApplicationGatewayNetworkIsolation, so every stamp gateway is network-isolated and ARM refuses
// ANY Private Link configuration on it (ApplicationGatewayNetworkIsolationNotSupportedWithFeature). OFF must render the pre-#5495 gateway.

test('flag OFF (default): no Private Link configuration, no 8080 listener, no route, no lock, stamp-host aud (breaks on a privateLinkConfigurations present when off)', () => {
  // Breaks if the default flips to true: every stamp gateway would again carry privateLinkConfigurations and ARM would refuse it.
  assert.equal(health.parameters.fhirViaFrontDoorEnabled.defaultValue, false, 'the flag must default to false');
  assert.equal(ingress.parameters.frontDoorPrivateLinkEnabled.defaultValue, false);
  // Breaks if the flag is not the FIRST conjunct of the gate (a Front Door profile alone would turn the path on).
  assert.match(String(health.variables.fdFhirDeploy), /^\[and\(and\(and\(and\(parameters\('fhirViaFrontDoorEnabled'\), variables\('cpDeploy'\)\)/);
  // The route/WAF/security-policy module and the stamp's Private Link + lock flags all key on that one variable.
  assert.equal(dep('lhds-afd-fhir-').condition, "[variables('fdFhirDeploy')]");
  assert.equal(dep('lhds-stamp-').properties.parameters.frontDoorPrivateLinkEnabled.value, "[variables('fdFhirDeploy')]");
  assert.equal(dep('lhds-stamp-').properties.parameters.publicListenerLocked.value, "[and(variables('fdFhirDeploy'), parameters('publicListenerLocked'))]");
  // The gateway body: strip every flag-on arm `if(parameters('frontDoorPrivateLinkEnabled'), <X>, createObject())` (what the expression
  // evaluates to with the flag false) from the compiled gateway; NO privateLinkConfiguration(s) substring may remain, not even as a
  // null. Breaking value: `privateLinkConfigurations: flag ? [...] : null` (the key present, even as null) leaves the key outside any arm.
  const [gw] = ofType(ingress, 'Microsoft.Network/applicationGateways');
  const ARM_OPEN = "if(parameters('frontDoorPrivateLinkEnabled'), ";
  const stripArms = (text) => {
    let s = text;
    for (let i = s.indexOf(ARM_OPEN); i >= 0; i = s.indexOf(ARM_OPEN)) {
      let depth = 1;
      let j = i + ARM_OPEN.length - 0;
      for (; depth > 0 && j < s.length; j += 1) { if (s[j] === '(') depth += 1; else if (s[j] === ')') depth -= 1; }
      const call = s.slice(i, j);
      assert.ok(call.endsWith(', createObject())'), `a flag arm must fall back to an EMPTY object (key absent), got ${call.slice(-60)}`);
      s = s.slice(0, i) + 'createObject()' + s.slice(j);
    }
    return s;
  };
  const offBody = stripArms(JSON.stringify(gw.properties));
  assert.doesNotMatch(offBody, /privateLinkConfiguration/);
  // Positive control: the arms did contain the keys, so the strip removed something real.
  assert.match(JSON.stringify(gw.properties), /privateLinkConfigurations/);
  assert.match(JSON.stringify(gw.properties), /'privateLinkConfiguration', createObject/);
  for (const v of ['frontendPorts', 'httpListeners', 'routingRules']) {
    assert.match(JSON.stringify(ingress.variables[v]), /if\(parameters\('frontDoorPrivateLinkEnabled'\)/, `${v} must carry the 8080 listener/rule only when the flag is on`);
  }
  // NSG lock rules: the deny rule exists only inside the publicListenerLocked arm, which fdFhirDeploy gates (above).
  assert.match(JSON.stringify(network.resources), /publicListenerLocked/);
  // Stamp-host aud: with the flag off the FHIR base falls to the stamp ingress URL, and the engine base is the SAME variable.
  const cp = dep('lhds-control-plane-');
  assert.match(JSON.stringify(cp.properties.parameters.authFhirBaseUrl), /if\(variables\('fdFhirDeploy'\), .*outputs\.fhirEdgeBaseUrl\.value, if\(empty\(.*\), '', format\('https:\/\/\{0\}', /);
  assert.equal(JSON.stringify(cp.properties.parameters.stampBaseUrl), JSON.stringify(cp.properties.parameters.authFhirBaseUrl));
  assert.match(JSON.stringify(health.outputs.healthFhirEdgeState), /fhirViaFrontDoorEnabled is false \(default, #5560\)/);
});

test('flag OFF in deploy-health: every deployment passes the flag; approve, Front Door verify, lock and lock-verify are gated on it; lock state is not read; a notice says why', () => {
  const FLAG = /fhir_via_front_door == true/;
  const blockOf = (n) => stepScript(n).block;
  for (const n of ['Approve the Front Door private-endpoint connection on the stamp Application Gateway', FHIRVERIFY, 'Deploy health.bicep phase 3 (lock the public listener to Front Door)', LOCKVERIFY]) {
    // Breaks if the gate is dropped from one of them: that step would fail or claim a lock on a gateway that has none.
    assert.match(blockOf(n), FLAG, n);
  }
  for (const n of ['Bicep what-if', 'Deploy health.bicep', 'Deploy health.bicep phase 2 (TLS listener on the issued certificate, stamp PDP)']) {
    assert.match(stepScript(n).script, /fhirViaFrontDoorEnabled="\$\{FHIR_FD:-false\}"/, n);
    assert.match(blockOf(n), /FHIR_FD: \$\{\{ inputs\.fhir_via_front_door \}\}/, n);
  }
  assert.match(stepScript('Deploy health.bicep phase 3 (lock the public listener to Front Door)').script, /fhirViaFrontDoorEnabled=true/);
  assert.match(wfText, /fhir_via_front_door:\n {8}description: [^\n]*\n {8}type: boolean\n {8}default: false/);
  // Lock-state step with the flag off: locked=false, NO estate read, a true notice, exit 0 (unlock_public_listener stays harmless either way).
  for (const unlock of ['false', 'true']) {
    const r = runStep(LOCKSTATE, { az: 'exit 9', files: lockFiles, env: { FHIR_FD: 'false', UNLOCK: unlock } });
    assert.equal(r.status, 0, r.out);
    assert.ok(r.outputs.split('\n').includes('locked=false'), r.outputs);
    assert.equal(r.calls, '', 'flag off must not read the estate');
    assert.match(r.out, /fhir_via_front_door is false \(#5560\)/);
  }
  const note = blockOf('Note that the FHIR base is not served through Front Door');
  assert.match(note, /inputs\.fhir_via_front_door != true/);
  assert.match(note, /NOT locked/);
});
