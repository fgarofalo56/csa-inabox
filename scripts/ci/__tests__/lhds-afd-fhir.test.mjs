/**
 * LHDS tenant FHIR base through Front Door (#5495).
 *
 * Defect: the FHIR base `{stamp ingress}/{tenant}/fhir` is the stamp Application Gateway, which presents a Key Vault
 * SELF-SIGNED certificate, so real SMART apps cannot trust it. It is now served by the existing Front Door Premium profile
 * on a dedicated endpoint (trusted certificate). The first design (#5556) made the stamp gateway the origin over Private
 * Link; the gateway is network-isolated and ARM refuses a Private Link configuration on it (P0 #5560). The origin is now a
 * PRIVATE LINK SERVICE that AKS creates on the edge router's internal load balancer, so FHIR traffic skips the gateway, and
 * the gateway public listener is then locked to Front Door.
 *
 * Two methods, stated: (1) compile the bicep with `az bicep build` and read the compiled ARM (a missing `az` FAILS the suite);
 * (2) EXECUTE the shell (scripts/csa-loom/approve-pls-private-endpoints.sh and the deploy-health.yml step scripts) under bash with
 * a stub `az` / `curl`. Nothing here deploys, so nothing here proves a live route, a live Private Link connection, that AKS
 * really creates the service from the annotations, or that the NSG deny leaves the Private Link path alone: that stays
 * "merged, not deployed" until deploy-health has run on dev01.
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

test('route: ONE route, exactly /*, HTTP to the origin, HTTPS from the client, created only once the Private Link Service exists (breaks on /{tenant}/fhir/*, a second route, HttpsOnly, Http client protocol, or an unconditional route)', () => {
  const routes = ofType(fhir, 'Microsoft.Cdn/profiles/afdEndpoints/routes');
  // Breaks on a per-tenant route (tenant sprawl in Front Door, decision 4).
  assert.equal(routes.length, 1, 'exactly one route for all tenants');
  // Breaks if the route is unconditional: the first health.bicep deployment (service not created yet) would point a route at an origin
  // group with no origin, and Front Door would refuse it.
  assert.equal(routes[0].condition, "[parameters('plsReady')]");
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

test('origin: Private Link to the edge router Private Link SERVICE (not the gateway), NO groupId, HTTP port 80, host header = the endpoint, created only when plsReady', () => {
  const [o] = ofType(fhir, 'Microsoft.Cdn/profiles/originGroups/origins');
  assert.ok(o, 'no origin');
  assert.equal(o.condition, "[parameters('plsReady')]", 'an unconditional origin names a service that does not exist yet and Front Door refuses it');
  const pl = o.properties.sharedPrivateLinkResource;
  // Breaks if the target is anything but the service id input: the first design named the gateway id, which cannot take Private Link (#5560).
  assert.equal(pl.privateLink.id, "[parameters('plsId')]");
  assert.equal(pl.privateLinkLocation, "[parameters('plsLocation')]");
  // Breaks if a groupId is set: a Private Link Service has no sub-resource, and a leftover gateway frontend name would make ARM refuse the origin.
  assert.equal(Object.hasOwn(pl, 'groupId'), false, 'a PLS origin has no groupId');
  // Breaks if any gateway input comes back (the module would again be a gateway origin): none of these parameters may exist.
  for (const gone of ['gatewayId', 'gatewayFrontendName', 'gatewayHttpPort', 'gatewayLocation']) {
    assert.equal(Object.hasOwn(fhir.parameters, gone), false, `parameter ${gone} must not exist: the gateway is not an origin`);
  }
  assert.equal(JSON.stringify(fhir).includes('applicationGateways'), false, 'no Application Gateway reference may remain in the Front Door module');
  // Breaks if httpPort is not 80: the router Service listens on 80 (edge-router.bicep ports[0].port) and the ILB forwards only that.
  assert.equal(o.properties.httpPort, 80);
  assert.match(read(`${BICEP}/modules/health/edge-router.bicep`), /'      port: 80'/, 'the router Service must expose the port the origin uses');
  // The router derives the forwarded host from the Host it receives (a client X-Original-Host is ignored): it must be the host the CLIENT used.
  assert.match(String(o.properties.originHostHeader), /afdEndpoints.*hostName|reference\(/);
  assert.notEqual(o.properties.originHostHeader, "[parameters('originHostName')]");
  // The request message is the approval's only non-reproducible identity: it names the profile + endpoint and hashes the profile id, and
  // the module outputs it for the approval step (empty until the origin exists).
  assert.equal(pl.requestMessage, "[variables('requestMessage')]");
  assert.match(String(fhir.variables.requestMessage), /Front Door Premium.*profileName.*endpointName.*uniqueString\(.*stampName/s);
  assert.match(String(fhir.outputs.requestMessage.value), /if\(parameters\('plsReady'\), variables\('requestMessage'\), ''\)/);
});

test('edge router: AKS creates the Private Link Service from azure-pls-* annotations on the internal LB Service; auto-approval and proxy protocol are NOT set', () => {
  const src = read(`${BICEP}/modules/health/edge-router.bicep`);
  const ann = src.slice(src.indexOf('var plsAnnotations'), src.indexOf('var nginxTemplate'));
  // Breaks if the create annotation or the name annotation is dropped: no service, or one whose name bicep cannot compute.
  assert.match(ann, /azure-pls-create: "true"/);
  assert.match(ann, /azure-pls-name: "\$\{plsName\}"/);
  assert.match(ann, /azure-pls-ip-configuration-subnet: "\$\{plsSubnetName\}"/);
  // Breaks on azure-pls-auto-approval: every connection would be approved with no filter, by subscription list, which cannot name Front Door's
  // Microsoft-managed subscription. Breaks on proxy-protocol true: nginx does not parse PROXY protocol, every request would fail.
  assert.doesNotMatch(ann.replace(/\/\/.*$/gm, ''), /azure-pls-auto-approval/);
  assert.doesNotMatch(ann, /azure-pls-proxy-protocol: "true"/);
  // The annotations sit on the SAME Service as the pinned internal LB address (between its annotations and its spec), so the service
  // fronts that frontend and not another.
  const svc = src.slice(src.indexOf("'kind: Service'"));
  assert.ok(svc.indexOf('azure-load-balancer-ipv4') < svc.indexOf('  plsAnnotations\n'), 'the pls annotations must follow the ilb ones');
  assert.ok(svc.indexOf('  plsAnnotations\n') < svc.indexOf("'spec:'"), 'the pls annotations must precede spec');
  // Visibility is omitted by default (RBAC only, the most restrictive) and emitted only when supplied.
  assert.match(ann, /empty\(plsVisibility\) \? \[\] : \[/);
  // Learn (aks/internal-lb): the default PLS name derives from a generated frontend config name, so the module must set it.
  assert.match(src, /^param plsName string = ''$/m);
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

test('gateway: NO Private Link configuration, NO Front Door listener, NO extra frontend port, anywhere in the compiled health.bicep (breaks on any privateLinkConfiguration* key coming back)', () => {
  // The whole compiled deployment, nested modules included: ARM refuses ANY privateLinkConfigurations on the network-isolated gateway
  // (ApplicationGatewayNetworkIsolationNotSupportedWithFeature, P0 #5560), so there must be no code path that renders one, flag or no flag.
  const everything = JSON.stringify(health);
  // Breaks if a privateLinkConfiguration(s) key or reference is re-added to the gateway in any arm.
  assert.doesNotMatch(everything, /privateLinkConfiguration/i);
  for (const gone of ['frontDoorPrivateLinkEnabled', 'privateLinkSubnetId', 'frontDoorListenerPort', 'port-fd', 'listener-fd', 'rule-fd-backend', 'snet-agw-pl', 'agwPlPrefix']) {
    assert.equal(everything.includes(gone), false, `${gone} must not exist: the gateway is not a Front Door origin`);
  }
  // Positive control (the strings above would also be absent from an EMPTY compile): the gateway is still there with its public frontend,
  // the HTTPS listener arm and the redirect rule, so the absence is not an artefact of a broken compile.
  const [gw] = ofType(ingress, 'Microsoft.Network/applicationGateways');
  assert.ok(gw, 'no gateway in the compiled ingress');
  assert.match(JSON.stringify(gw.properties.frontendIPConfigurations), /publicIPAddress/);
  assert.match(JSON.stringify(ingress.variables.httpListeners), /listener-https/);
  assert.match(JSON.stringify(ingress.variables.routingRules), /rule-http-redirect/);
  assert.equal(ingress.variables.feName, 'fe-public');
  assert.equal(Object.hasOwn(ingress.parameters, 'frontDoorPrivateLinkEnabled'), false);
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

test('network: the Private Link Service NAT subnet is dedicated, idx10 (NOT the retired idx9 orphan, NOT the gateway prefix), policies Disabled, only when fhirPlsEnabled; snet-agw-pl is gone', () => {
  const subnets = ofType(network, 'Microsoft.Network/virtualNetworks/subnets');
  // Breaks if the orphan subnet is redeclared (the user asked for it removed) under any spelling.
  assert.equal(subnets.some((s) => /snet-agw-pl/.test(String(s.name))), false, 'snet-agw-pl must not be declared');
  const sn = subnets.find((s) => /snet-fhir-pls/.test(String(s.name)));
  assert.ok(sn, 'no snet-fhir-pls');
  // Breaks if the policy is left enabled (Learn: the NAT IP configuration cannot be created on the subnet).
  assert.equal(sn.properties.privateLinkServiceNetworkPolicies, 'Disabled');
  assert.equal(sn.properties.addressPrefix, "[variables('plsPrefix')]");
  // Breaks if idx9 is reused: the orphan snet-agw-pl from run 46342664556 still holds that /24 on dev01 and the VNet update would fail on the overlap.
  assert.match(String(network.variables.plsPrefix), /, 24, 10\)/);
  assert.match(String(network.variables.agwPrefix), /, 24, 6\)/);
  assert.equal(sn.condition, "[parameters('fhirPlsEnabled')]");
  assert.equal(network.parameters.fhirPlsEnabled.defaultValue, false, 'a stamp without Front Door must keep its VNet unchanged');
  assert.match(String(network.outputs.plsSubnetName.value), /if\(parameters\('fhirPlsEnabled'\)/);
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
  // The host does not depend on the origin: the endpoint host exists with plsReady=false, so the AS base is the same on every run.
  assert.match(JSON.stringify(health.outputs.healthFhirEdgeState), /endpointHostName/);
});

test('the Front Door FHIR module deploys on the profile resource group, gated on fdFhirDeploy, after the stamp, with the Private Link Service id computed from the NODE resource group', () => {
  const fe = dep('lhds-afd-fhir-');
  assert.equal(fe.condition, "[variables('fdFhirDeploy')]");
  assert.equal(fe.resourceGroup, "[variables('fdResourceGroup')]");
  const prm = fe.properties.parameters;
  // Breaks if the origin target goes back to the gateway id, or the module is handed the gateway frontend / port.
  for (const gone of ['gatewayId', 'gatewayFrontendName', 'gatewayHttpPort']) assert.equal(Object.hasOwn(prm, gone), false, gone);
  assert.equal(prm.plsReady.value, "[parameters('fhirPlsReady')]");
  // Breaks if the id is built in the STAMP resource group or from anything but the stamp's node resource group output: AKS creates the
  // service in the node resource group (MC_*), so Front Door would be pointed at a service that cannot exist where the id says.
  // The variable is inlined into the parameter expression by the compiler, so the expression itself is read.
  const idExpr = JSON.stringify(prm.plsId);
  assert.match(idExpr, /resourceId\(subscription\(\)\.subscriptionId, string\(reference\(.*\.outputs\.stamp\.value\.aksNodeResourceGroup\), 'Microsoft\.Network\/privateLinkServices', variables\('fhirPlsName'\)\)/);
  assert.match(idExpr, /^"\[if\(variables\('fdFhirDeploy'\)/, 'the id must be empty when the path is off');
  // The name the router asks AKS for and the name the origin targets are ONE variable, so they cannot drift.
  const edge = dep('lhds-edge-');
  assert.match(JSON.stringify(edge.properties.parameters.plsName), /variables\('fhirPlsName'\)/);
  assert.match(JSON.stringify(edge.properties.parameters.plsSubnetName), /plsSubnetName/);
  const stamp = dep('lhds-stamp-');
  // Breaks if the stamp's flag reads a module output (a cycle: the stamp would wait on a module that waits on the stamp).
  assert.equal(stamp.properties.parameters.fhirPlsEnabled.value, "[variables('fdFhirDeploy')]");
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
  // GCC-High takes the SAME branch (Front Door exists there) but a Private Link Service on an AKS ILB in usgovarizona has no receipt:
  // the param file must say so (cloud-parity.md: an unexercised boundary is named as such).
  assert.match(read(`${BICEP}/health-params/gcc-high-health.bicepparam`), /UNMEASURED.*Private Link Service/s);
});

test('aks guard: a hand-set frontDoor on the aks control plane deploys NO FHIR route and NO lock (a lock would close the stamp-ingress /auth issuer), and says why', () => {
  // Breaks if the cpPlatform term is dropped from fdFhirDeploy: the lock flag would reach the stamp on aks.
  assert.match(String(health.variables.fdFhirDeploy), /equals\(variables\('cpPlatform'\), 'containerApps'\)/);
  const state = JSON.stringify(health.outputs.healthFhirEdgeState);
  assert.match(state, /control plane runs on aks.*public listener is NOT locked/s);
  // The stamp lock flag is derived from the guarded variable (positive control that the guard reaches the lock).
  assert.equal(dep('lhds-stamp-').properties.parameters.publicListenerLocked.value, "[and(variables('fdFhirDeploy'), parameters('publicListenerLocked'))]");
});

// ── approve-pls-private-endpoints.sh, executed ───────────────────────────────

const PLS = '/subscriptions/00000000-0000-4000-8000-000000000000/resourceGroups/MC_rg-csa-loom-health-dev01-centralus_aks-lhds-dev01_centralus/providers/Microsoft.Network/privateLinkServices/pls-lhds-fhir-dev01';
// What afd-fhir.bicep emits as requestMessage (profile/endpoint + hash + the fixed tail). The script compares for EQUALITY.
const FD_DESC = 'Front Door Premium fd-loom-abc/lhds-fhir-dev01 q7x2k4m9p1a3s -> LHDS FHIR edge router Private Link Service';
// Front Door's managed private endpoint (shape MEASURED 2026-11-29 on a live Front Door -> Container Apps connection): a Microsoft-owned
// subscription, resource group eafd-<...>, privateEndpoints/<guid>. A spoofer's endpoint lives in a subscription of their own.
const FD_PE = '/subscriptions/11111111-1111-4111-8111-111111111111/resourceGroups/eafd-Prod-centralus/providers/Microsoft.Network/privateEndpoints/e809765e-d6e6-4f2c-8ed3-cd93428f60df';
const EVIL_PE = '/subscriptions/22222222-2222-4222-8222-222222222222/resourceGroups/rg-attacker/providers/Microsoft.Network/privateEndpoints/pe-evil';
// The attacker also copies the eafd-* shape in a subscription of their own AND the exact message (the residual #5558 named).
const EVIL_EAFD_PE = '/subscriptions/22222222-2222-4222-8222-222222222222/resourceGroups/eafd-attacker/providers/Microsoft.Network/privateEndpoints/pe-evil2';
// The same shape and message but in the PLS's OWN subscription: Front Door never hosts its endpoint there.
const OWN_SUB_PE = '/subscriptions/00000000-0000-4000-8000-000000000000/resourceGroups/eafd-own/providers/Microsoft.Network/privateEndpoints/pe-own';
const conn = (name, status, description, pe = FD_PE) => ({ id: `${PLS}/privateEndpointConnections/${name}`, name, privateEndpoint: { id: pe }, privateLinkServiceConnectionState: { status, description } });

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
    env: { ...process.env, MSYS_NO_PATHCONV: '1', VERIFY_ATTEMPTS: '3', PLS_ATTEMPTS: '2', PATH: `${d}/bin:${process.env.PATH}`, GITHUB_OUTPUT: `${d}/out.txt`, GITHUB_STEP_SUMMARY: `${d}/summary.md`, ...env },
  });
  const rd = (f) => { try { return readFileSync(join(dir, f), 'utf8'); } catch { return ''; } };
  const result = { ...r, out: `${r.stdout}\n${r.stderr}`, outputs: rd('out.txt'), summary: rd('summary.md'), calls: rd('az-calls.log') };
  rmSync(dir, { recursive: true, force: true });
  return result;
}
const APPROVE_SH = resolve(root, 'scripts/csa-loom/approve-pls-private-endpoints.sh');
// A stateful az stub: the list answers `before` until an `approve` call is made, then `after`. Like real ARM, an approve OVERWRITES the
// approved connection's description with the approver's --description (measured, deploy-health run 46540354754): the earlier stub kept the
// original message, which is why no test saw the script refuse its own approval.
const azList = (before, after = before) => `
case "$*" in
  "network private-endpoint-connection list"*)
    if [ -f "$(dirname "$0")/../approve-arg.txt" ]; then
      echo '${JSON.stringify(after)}' | jq -c --arg id "$(sed -n 1p "$(dirname "$0")/../approve-arg.txt")" --arg d "$(sed -n 2p "$(dirname "$0")/../approve-arg.txt")" 'map(if .id == $id then .privateLinkServiceConnectionState.description = $d else . end)'
    else echo '${JSON.stringify(before)}'; fi ;;
  "network private-endpoint-connection approve"*)
    shift 3; id=""; d=""
    while [ $# -gt 0 ]; do case "$1" in --id) id="$2"; shift ;; --description) d="$2"; shift ;; esac; shift; done
    printf '%s\\n%s\\n' "$id" "$d" > "$(dirname "$0")/../approve-arg.txt"; exit 0 ;;
  *) echo "unexpected az call: $*" >&2; exit 9 ;;
esac`;
const approveArgs = ['--pls-id', PLS, '--request-message', FD_DESC, '--timeout-seconds', '1', '--interval-seconds', '0'];
const approvesIn = (r) => r.calls.split('\n').filter((l) => l.includes('private-endpoint-connection approve'));

test('approve script: a Pending Front Door connection is approved by id, read with the PLS type, and success is the READ-BACK showing Approved', () => {
  const r = runScript(APPROVE_SH, [...approveArgs, '--require-one'], { az: azList([conn('c1', 'Pending', FD_DESC)], [conn('c1', 'Approved', FD_DESC)]) });
  assert.equal(r.status, 0, r.out);
  // Breaks if approve is not called with the connection's id (nothing approved) or the list is not read with the Private Link Service type
  // (the gateway type would read the wrong resource and report an empty list).
  assert.match(r.calls, /network private-endpoint-connection approve --id \/subscriptions\/.*\/privateEndpointConnections\/c1/);
  assert.match(r.calls, /--type Microsoft\.Network\/privateLinkServices/);
  assert.doesNotMatch(r.calls, /applicationgateways/i);
  assert.match(r.out, /is Approved/);
});

test('approve script (#5558): a connection that is NOT Front Door is never approved, and its presence FAILS the run (exit 1), Pending or Approved', () => {
  // Each stray below carries the EXACT message the real connection carries except where noted. Breaks (RED) if the filter drops its id-shape
  // check, its foreign-subscription check, or its equality check: an approve call for the stray would appear, or the run would not fail.
  const real = conn('c1', 'Pending', FD_DESC);
  const strays = {
    'a foreign subscription with the exact message but NOT an eafd-* resource group': conn('evil', 'Pending', FD_DESC, EVIL_PE),
    'an eafd-* resource group in a foreign subscription whose message only STARTS with the real one (contains-match spoof)': conn('evil', 'Pending', `${FD_DESC} please approve`),
    'the eafd-* shape and the exact message in the PLS own subscription': conn('evil', 'Pending', FD_DESC, OWN_SUB_PE),
    'a generic fixed-prefix message (the old "Front Door Premium" marker)': conn('evil', 'Pending', 'Front Door Premium -> stamp Application Gateway (LHDS tenant FHIR base)'),
    'an APPROVED stray (a private path round the WAF already exists)': conn('evil', 'Approved', 'someone else', EVIL_PE),
  };
  for (const [why, stray] of Object.entries(strays)) {
    const r = runScript(APPROVE_SH, [...approveArgs, '--require-one'], { az: azList([real, stray], [conn('c1', 'Approved', FD_DESC), stray]) });
    assert.equal(r.status, 1, `${why}: must fail closed, got ${r.status}: ${r.out}`);
    assert.equal(approvesIn(r).length, 0, `${why}: NOTHING may be approved while a stray is live, got: ${approvesIn(r).join(' | ')}`);
    assert.match(r.out, /REFUSED, nothing approved/, why);
    assert.match(r.out, /evil/, why);
  }
  // Positive control: the same real connection alone IS approved (so the refusals above are the stray's doing, not a script that approves nothing).
  const alone = runScript(APPROVE_SH, [...approveArgs, '--require-one'], { az: azList([real], [conn('c1', 'Approved', FD_DESC)]) });
  assert.equal(alone.status, 0, alone.out);
  assert.equal(approvesIn(alone).length, 1);
  // A Rejected stray is history and does not block: the run still approves the real one (the strays above are refused for being LIVE).
  const rejected = runScript(APPROVE_SH, [...approveArgs, '--require-one'], { az: azList([real, conn('old', 'Rejected', 'someone else', EVIL_PE)], [conn('c1', 'Approved', FD_DESC), conn('old', 'Rejected', 'someone else', EVIL_PE)]) });
  assert.equal(rejected.status, 0, rejected.out);
  // The attacker copying BOTH the eafd shape and the exact message in a foreign subscription is indistinguishable from Front Door by text:
  // it matches, so the defence is the second rule, exactly one candidate. Two matching Pending connections must refuse to guess.
  const twin = runScript(APPROVE_SH, [...approveArgs, '--require-one'], { az: azList([real, conn('twin', 'Pending', FD_DESC, EVIL_EAFD_PE)]) });
  assert.equal(twin.status, 1, twin.out);
  assert.equal(approvesIn(twin).length, 0, 'two look-alike candidates: approve neither');
  assert.match(twin.out, /AMBIGUOUS/);
});

test('approve script: the id-shape and subscription checks each independently refuse (dropping either one approves a spoof)', () => {
  // Only the spoof is present, so the run cannot succeed by approving something else. Each spoof differs from a real connection in EXACTLY one
  // property, so each check is killed by its own spoof and not masked by the others.
  const onlyShape = runScript(APPROVE_SH, [...approveArgs, '--require-one'], { az: azList([conn('x', 'Pending', FD_DESC, EVIL_PE)]) });
  assert.equal(onlyShape.status, 1, `id shape ignored? ${onlyShape.out}`);
  assert.equal(approvesIn(onlyShape).length, 0);
  const onlySub = runScript(APPROVE_SH, [...approveArgs, '--require-one'], { az: azList([conn('x', 'Pending', FD_DESC, OWN_SUB_PE)]) });
  assert.equal(onlySub.status, 1, `own-subscription check ignored? ${onlySub.out}`);
  assert.equal(approvesIn(onlySub).length, 0);
  const onlyMsg = runScript(APPROVE_SH, [...approveArgs, '--require-one'], { az: azList([conn('x', 'Pending', `${FD_DESC}!`)]) });
  assert.equal(onlyMsg.status, 1, `equality ignored (contains-match)? ${onlyMsg.out}`);
  assert.equal(approvesIn(onlyMsg).length, 0);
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

// The note an earlier version of the script wrote as the approval description, lifted from the script rather than transcribed.
const LEGACY_NOTE = readFileSync(APPROVE_SH, 'utf8').match(/^\s*LEGACY_APPROVAL='([^']+)'/m)?.[1];

test('approve script (run 46540354754): the approval description IS the request message, so the read-back and every later run still recognise the connection; a connection an earlier version approved with its note is recognised only when Approved and Front Door-shaped', () => {
  assert.ok(LEGACY_NOTE && LEGACY_NOTE.startsWith('Auto-approved by CSA Loom deploy'), `LEGACY_APPROVAL not found in the script: ${LEGACY_NOTE}`);
  // Breaks if the approve call writes anything but the exact request message (the stub overwrites the description like ARM, so a different
  // note makes the read-back refuse its own approval: exit 1, the live failure).
  const fresh = runScript(APPROVE_SH, [...approveArgs, '--require-one'], { az: azList([conn('c1', 'Pending', FD_DESC)], [conn('c1', 'Approved', FD_DESC)]) });
  assert.equal(fresh.status, 0, fresh.out);
  assert.ok(fresh.calls.includes(`--description ${FD_DESC}`), fresh.calls);
  // Idempotent re-run: the connection this script approved is already Approved with the message; nothing is approved again.
  const rerun = runScript(APPROVE_SH, [...approveArgs, '--require-one'], { az: azList([conn('c1', 'Approved', FD_DESC)]) });
  assert.equal(rerun.status, 0, rerun.out);
  assert.equal(approvesIn(rerun).length, 0, rerun.calls);
  // dev01 today: Front Door's connection was Approved by the earlier version with its note. Breaks if the legacy note is not accepted on an
  // Approved Front Door-shaped connection (every deploy would refuse it as a stray).
  const legacy = runScript(APPROVE_SH, [...approveArgs, '--require-one'], { az: azList([conn('c1', 'Approved', LEGACY_NOTE)]) });
  assert.equal(legacy.status, 0, legacy.out);
  assert.equal(approvesIn(legacy).length, 0, legacy.calls);
  // A PENDING connection carrying the legacy note is text the requester chose: a stray. Breaks if the legacy acceptance drops its
  // `status == "Approved"` term (anyone could write the note into a request and be approved).
  const pendingLegacy = runScript(APPROVE_SH, [...approveArgs, '--require-one'], { az: azList([conn('c1', 'Pending', LEGACY_NOTE)]) });
  assert.equal(pendingLegacy.status, 1, pendingLegacy.out);
  assert.equal(approvesIn(pendingLegacy).length, 0, pendingLegacy.calls);
  assert.match(pendingLegacy.out, /REFUSED, nothing approved/);
  // An Approved connection with the legacy note but NOT Front Door-shaped (own subscription, or not eafd-*) is still a stray. Breaks if the
  // legacy branch bypasses conditions 1 and 2.
  for (const pe of [OWN_SUB_PE, EVIL_PE]) {
    const r = runScript(APPROVE_SH, [...approveArgs, '--require-one'], { az: azList([conn('c1', 'Pending', FD_DESC), conn('x', 'Approved', LEGACY_NOTE, pe)]) });
    assert.equal(r.status, 1, `${pe}: ${r.out}`);
    assert.equal(approvesIn(r).length, 0, r.calls);
  }
});

test('approve script: an approve call that succeeds but leaves the connection Pending FAILS (the call exit is not the verdict)', () => {
  const r = runScript(APPROVE_SH, approveArgs, { az: azList([conn('c1', 'Pending', FD_DESC)], [conn('c1', 'Pending', FD_DESC)]) });
  assert.notEqual(r.status, 0, r.out);
  assert.match(r.out, /read-back .* never showed exactly one Approved/);
});

test('approve script: refuses an id that is not a Private Link Service (exit 3), and a missing request message (exit 3), instead of reading a wrong list or approving blind', () => {
  const gw = runScript(APPROVE_SH, ['--pls-id', '/subscriptions/s/resourceGroups/r/providers/Microsoft.Network/applicationGateways/agw', '--request-message', FD_DESC], { az: 'exit 9' });
  assert.equal(gw.status, 3, gw.out);
  assert.equal(gw.calls, '', 'az must not be called with a wrong resource type (the retired gateway target is refused)');
  // Breaks if the message becomes optional: with no message the filter has nothing to compare, and everything shaped like Front Door would match.
  const nomsg = runScript(APPROVE_SH, ['--pls-id', PLS], { az: 'exit 9' });
  assert.equal(nomsg.status, 3, nomsg.out);
  assert.equal(nomsg.calls, '');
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
  healthStamp: { value: { ingressPublicFqdn: 'lhds-dev01-abc.centralus.cloudapp.azure.com', ingressGatewayId: '/gw' } },
  ...extra,
});
// curl stub: -o body, status per URL. `fd` answers the Front Door host, `neg` the control-plane path, `pub` the stamp FQDN (000 + exit 28 = no TCP answer).
const curlFor = ({ fdCode = 200, fdBody = 'ok', neg = 404, pub = '000', meta = '' }) => `
OUT=""; URL=""
while [ $# -gt 0 ]; do case "$1" in -o) OUT="$2"; shift 2 ;; http*) URL="$1"; shift ;; *) shift ;; esac; done
case "$URL" in
  https://lhds-fhir-dev01.z01.azurefd.net/healthz) [ "$OUT" != /dev/null ] && printf '%s' '${fdBody}' > "$OUT"; printf '%s' ${fdCode} ;;
  https://lhds-fhir-dev01.z01.azurefd.net/api/health/tenants) printf '%s' ${neg} ;;
  https://lhds-fhir-dev01.z01.azurefd.net/t-demo/fhir/metadata) printf '%s' '${meta}' > "$OUT"; printf '%s' 200 ;;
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

const RUNENV = { GITHUB_RUN_ID: '123' };
const PLSREAD = 'Read the FHIR edge router Private Link Service back';
const PLSORIGIN = 'Create the Front Door FHIR origin and route on the Private Link Service';
const PLSAPPROVE = 'Approve the Front Door private-endpoint connection on the Private Link Service';
const ILB = '10.60.3.232';
const plsOutputs = (edge = { deployed: true, ilbIp: ILB }) => JSON.stringify({
  healthFhirEdgeState: { value: { viaFrontDoor: true, privateLinkService: { id: PLS }, completion: { subscriptionId: '33333333-3333-4333-8333-333333333333', resourceGroup: 'rg-hub', profileName: 'fd-loom-abc', stampName: 'dev01', plsId: PLS, plsLocation: 'centralus', originHostName: 'lhds-dev01-abc.centralus.cloudapp.azure.com', tags: { app: 'lhds' } } } },
  healthEdgeState: { value: edge },
});
// az stub for the service read: `show` answers `pls`, `lb frontend-ip show` answers `ip`.
// The frontend read answers ONLY the split-argument form, exactly as the real CLI does: `--ids` was refused live with exit 2
// (deploy-health run 46526938579). Breaks (the ok case goes red) if the step goes back to `--ids` or splits the id wrongly.
const plsAz = ({ show, ip = ILB, showRc = 0, showErr = '' }) => `
case "$*" in
  "network private-link-service show"*) if [ ${showRc} != 0 ]; then echo '${showErr}' >&2; exit ${showRc}; fi; echo '${JSON.stringify(show)}' ;;
  "network lb frontend-ip show --subscription s -g MC_x --lb-name kubernetes-internal -n a1b2 "*) echo '${ip}' ;;
  "network lb frontend-ip show"*) echo 'ERROR: the following arguments are required: --lb-name, --resource-group/-g, -n/--name' >&2; exit 2 ;;
  *) echo "unexpected az call: $*" >&2; exit 9 ;;
esac`;
const plsOk = { provisioningState: 'Succeeded', loadBalancerFrontendIpConfigurations: [{ id: '/subscriptions/s/resourceGroups/MC_x/providers/Microsoft.Network/loadBalancers/kubernetes-internal/frontendIPConfigurations/a1b2' }] };

test('PLS read-back: ready=true only when the service is Succeeded AND fronts the router pinned ILB address; a different address, a missing service and an unreadable one all fail closed', () => {
  const files = { 'temp/outputs.json': plsOutputs() };
  const ok = runStep(PLSREAD, { az: plsAz({ show: plsOk }), files });
  assert.equal(ok.status, 0, ok.out);
  assert.ok(ok.outputs.split('\n').includes('ready=true'), ok.outputs);
  // Breaks if the read uses anything but the id the template computed (a wrong service would be verified instead).
  // A plain substring check: the id is compared literally, so no regex escaping is involved (CodeQL js/incomplete-sanitization).
  assert.ok(ok.calls.includes(`network private-link-service show --ids ${PLS}`), ok.calls);
  // Breaks if the frontend-address comparison is dropped: a service on ANOTHER frontend of the load balancer would be accepted and Front Door
  // would reach whatever listens there.
  const wrongIp = runStep(PLSREAD, { az: plsAz({ show: plsOk, ip: '10.60.3.99' }), files });
  assert.notEqual(wrongIp.status, 0, 'a service fronting 10.60.3.99 must not pass for a router on ' + ILB);
  assert.equal(wrongIp.outputs.includes('ready=true'), false);
  assert.match(wrongIp.out, /10\.60\.3\.99.*not the router's 10\.60\.3\.232/s);
  // Never created (the AKS cloud provider failed): bounded, then a failure that names what to read; ready is never written.
  const missing = runStep(PLSREAD, { az: plsAz({ show: {}, showRc: 3, showErr: 'ResourceNotFound: The Resource Microsoft.Network/privateLinkServices was not found' }), files });
  assert.notEqual(missing.status, 0);
  assert.equal(missing.outputs.includes('ready=true'), false);
  assert.match(missing.out, /did not reach Succeeded/);
  // R7: a permission failure is an UNKNOWN, not "does not exist"; it must stop at once and not claim the service is missing.
  const denied = runStep(PLSREAD, { az: plsAz({ show: {}, showRc: 1, showErr: 'AuthorizationFailed: no read' }), files });
  assert.notEqual(denied.status, 0);
  assert.match(denied.out, /Could not READ the Private Link Service/);
  assert.match(denied.out, /Not established: whether it exists/);
  assert.doesNotMatch(denied.out, /did not reach Succeeded/);
  // A router that was not deployed has no service: ready=false and exit 0, so the verify step reports it (it is not a silent pass).
  const noEdge = runStep(PLSREAD, { az: 'exit 9', files: { 'temp/outputs.json': plsOutputs({ deployed: false, reason: 'PDP not deployed' }) } });
  assert.equal(noEdge.status, 0, noEdge.out);
  assert.ok(noEdge.outputs.split('\n').includes('ready=false'));
  assert.equal(noEdge.calls, '', 'no az call for a router that was never deployed');
  // The frontend read uses the split form the real CLI demands (run 46526938579 refused --ids). Breaks if --ids comes back.
  assert.ok(ok.calls.includes('network lb frontend-ip show --subscription s -g MC_x --lb-name kubernetes-internal -n a1b2 '), ok.calls);
  assert.equal(ok.calls.includes('frontend-ip show --ids'), false, ok.calls);
  // A frontend id that is not a load balancer frontend id is refused before any az call. Breaks if the shape check is dropped (the
  // split would hand az empty or wrong parts) or loosened to accept an application gateway frontend.
  const badFe = { ...plsOk, loadBalancerFrontendIpConfigurations: [{ id: '/subscriptions/s/resourceGroups/MC_x/providers/Microsoft.Network/applicationGateways/agw/frontendIPConfigurations/a1b2' }] };
  const notLb = runStep(PLSREAD, { az: plsAz({ show: badFe }), files });
  assert.notEqual(notLb.status, 0);
  assert.equal(notLb.outputs.includes('ready=true'), false);
  assert.match(notLb.out, /is not a load balancer frontend id/);
  assert.equal(notLb.calls.includes('frontend-ip show'), false, notLb.calls);
});

test('Front Door origin step: deploys the module STANDALONE on the profile resource group with plsReady=true and the template tags, and hands the request message to the approval; no message = no approval', () => {
  const files = { 'temp/outputs.json': plsOutputs() };
  const az = (out) => `case "$*" in "deployment group create"*) echo '${JSON.stringify(out)}' ;; *) echo "unexpected az call: $*" >&2; exit 9 ;; esac`;
  const ok = runStep(PLSORIGIN, { az: az({ requestMessage: { value: FD_DESC }, originDeployed: { value: true } }), files, env: RUNENV });
  assert.equal(ok.status, 0, ok.out);
  // Breaks if plsReady is not true (no origin is created), the id is not the computed one, or the profile resource group is not used.
  assert.match(ok.calls, /deployment group create .*--resource-group rg-hub/);
  assert.match(ok.calls, /--template-file platform\/fiab\/bicep\/modules\/health\/afd-fhir\.bicep/);
  assert.match(ok.calls, /plsReady=true/);
  assert.ok(ok.calls.includes(`plsId=${PLS}`), ok.calls);
  assert.match(ok.calls, /tags=@temp\/fhir-tags\.json/);
  // Breaks if the message is not forwarded (the approval would then have nothing to compare).
  assert.ok(ok.outputs.split('\n').includes(`message=${FD_DESC}`), ok.outputs);
  // A module that reports no origin / no message is a failure: it would otherwise reach the approval with nothing to match on.
  const nothing = runStep(PLSORIGIN, { az: az({ requestMessage: { value: '' }, originDeployed: { value: false } }), files, env: RUNENV });
  assert.notEqual(nothing.status, 0);
  assert.equal(nothing.outputs.includes('message='), false);
  assert.match(nothing.out, /nothing is approved/);
  // A completion object missing an input stops BEFORE any deployment.
  const bad = JSON.parse(plsOutputs());
  delete bad.healthFhirEdgeState.value.completion.plsId;
  const missing = runStep(PLSORIGIN, { az: 'exit 9', files: { 'temp/outputs.json': JSON.stringify(bad) }, env: RUNENV });
  assert.notEqual(missing.status, 0);
  assert.equal(missing.calls, '');
  assert.match(missing.out, /no 'plsId'/);
});

test('ordering and gating: the origin follows the router apply, the approval follows the origin, the lock follows a verified Front Door read; earlier deployments pass the READ lock state and never plsReady', () => {
  const idx = (n) => wfText.indexOf(`- name: ${n}\n`);
  const order = ['Read the stamp public-listener lock state', 'Bicep what-if', 'Deploy health.bicep',
    'Apply the stamp FHIR edge router manifest (az aks command invoke)', PLSREAD, PLSORIGIN, PLSAPPROVE, FHIRVERIFY,
    'Deploy health.bicep phase 3 (lock the public listener to Front Door)', LOCKVERIFY].map(idx);
  assert.ok(order.every((i) => i > 0), `a step is missing: ${order}`);
  // Breaks if the origin is created before the router manifest is applied (the service does not exist: Front Door refuses the origin), the
  // approval runs before the origin (nothing to approve), or the lock runs before the Front Door read (it could cut the only working path).
  assert.deepEqual([...order].sort((a, b) => a - b), order, 'steps are out of order');
  // The retired gateway approval must be gone from the workflow: no step, no script reference.
  assert.equal(idx('Approve the Front Door private-endpoint connection on the stamp Application Gateway'), -1);
  assert.equal(wfText.includes('approve-agw-private-endpoints'), false);
  assert.equal(wfText.includes('--gateway-id'), false);
  assert.match(stepScript(PLSAPPROVE).script, /approve-pls-private-endpoints\.sh --pls-id "\$PLS_ID" --request-message "\$REQUEST_MESSAGE" --require-one/);
  assert.match(stepScript(PLSAPPROVE).block, /steps\.fhirorigin\.outcome == 'success'/);
  assert.match(stepScript(FHIRVERIFY).block, /steps\.fhirapprove\.outcome == 'success'/, 'the Front Door read must not run on an unapproved connection');
  // Breaks if the fallback is `ready != 'true'` again: a FAILED read-back (no ready written) would run the ~12 min verify against an origin
  // that was never created (run 46526938579). Only the explicit router-not-deployed `ready == 'false'` may bypass the approval.
  assert.match(stepScript(FHIRVERIFY).block, /steps\.fhirpls\.outputs\.ready == 'false'/);
  assert.equal(stepScript(FHIRVERIFY).block.includes("steps.fhirpls.outputs.ready != 'true'"), false);
  const lock = stepScript('Deploy health.bicep phase 3 (lock the public listener to Front Door)');
  assert.match(lock.block, /steps\.fhirverify\.outputs\.verified == 'true'/);
  assert.match(lock.block, /publicListenerLocked=true/);
  assert.match(lock.block, /inputs\.unlock_public_listener != true/);
  // Breaks if the lock deployment drops plsReady: health.bicep would compute the module without the origin and (once ARM stops merging) lose it.
  assert.match(lock.script, /fhirPlsReady=true/);
  for (const name of ['Bicep what-if', 'Deploy health.bicep', 'Deploy health.bicep phase 2 (TLS listener on the issued certificate, stamp PDP)']) {
    const { script, block } = stepScript(name);
    // Breaks if an earlier deployment hard-codes true (locks before verification) or false (re-opens a locked estate).
    assert.match(script, /publicListenerLocked="\$\{LOCKED:-false\}"/, name);
    assert.match(block, /LOCKED: \$\{\{ steps\.lockstate\.outputs\.locked \}\}/, name);
    assert.doesNotMatch(script, /publicListenerLocked=(true|false)\b/, name);
    // Breaks if plsReady=true is passed before the service exists (ARM would refuse the origin).
    assert.doesNotMatch(script, /fhirPlsReady/, `${name} runs before the service exists`);
  }
  // The certificate check dials the Internet path the lock closes: it must be skipped on a locked stamp.
  assert.match(stepScript('Verify the ingress presents the issued certificate').block, /steps\.lockstate\.outputs\.locked != 'true'/);
  // No discarded results in the new steps (R6/R7).
  for (const name of [LOCKSTATE, PLSREAD, PLSORIGIN, PLSAPPROVE, FHIRVERIFY, LOCKVERIFY]) {
    assert.doesNotMatch(stepScript(name).block, /\|\| true|continue-on-error/, name);
  }
});

// ── the flag: Front Door FHIR is ON by default since the live receipt (deploy-health run 46570027031), and OFF is a clean opt-out ───

test('flag ON by default since the live receipt: health.bicep and the workflow input default true; plsReady defaults false; the gate keys on the flag FIRST (breaks if the default flips back to false)', () => {
  // Breaks if the default is false again: the tenant FHIR base would fall back to the self-signed stamp host, the defect #5495 fixed
  // (proven live by deploy-health run 46570027031: Private Link Service, approval, metadata 200 through Front Door, listener locked).
  assert.equal(health.parameters.fhirViaFrontDoorEnabled.defaultValue, true, 'the flag must default to true');
  // Breaks if plsReady defaults true: the first deployment would create an origin on a service that does not exist yet.
  assert.equal(health.parameters.fhirPlsReady.defaultValue, false);
  assert.match(wfText, /fhir_via_front_door:\n {8}description: [^\n]*\n {8}type: boolean\n {8}default: true/);
  // Breaks if the flag is not the FIRST conjunct of the gate (a Front Door profile alone would turn the path on).
  assert.match(String(health.variables.fdFhirDeploy), /^\[and\(and\(and\(and\(parameters\('fhirViaFrontDoorEnabled'\), variables\('cpDeploy'\)\)/);
  // The module, the stamp's NAT subnet and the lock flag all key on that one variable.
  assert.equal(dep('lhds-afd-fhir-').condition, "[variables('fdFhirDeploy')]");
  assert.equal(dep('lhds-stamp-').properties.parameters.fhirPlsEnabled.value, "[variables('fdFhirDeploy')]");
  assert.equal(dep('lhds-stamp-').properties.parameters.publicListenerLocked.value, "[and(variables('fdFhirDeploy'), parameters('publicListenerLocked'))]");
  // OFF means NO Private Link Service is requested from AKS (an empty name drops every azure-pls-* annotation).
  assert.match(JSON.stringify(dep('lhds-edge-').properties.parameters.plsName), /if\(variables\('fdFhirDeploy'\), createObject\('value', variables\('fhirPlsName'\)\), createObject\('value', ''\)\)/);
  assert.match(JSON.stringify(dep('lhds-afd-fhir-').properties.parameters.plsId), /if\(variables\('fdFhirDeploy'\), createObject\('value', resourceId\(/);
  // Stamp-host aud on the fallback: with the flag off the FHIR base falls to the stamp ingress URL, and the engine base is the SAME variable.
  const cp = dep('lhds-control-plane-');
  assert.match(JSON.stringify(cp.properties.parameters.authFhirBaseUrl), /if\(variables\('fdFhirDeploy'\), .*outputs\.fhirEdgeBaseUrl\.value, if\(empty\(.*\), '', format\('https:\/\/\{0\}', /);
  assert.equal(JSON.stringify(cp.properties.parameters.stampBaseUrl), JSON.stringify(cp.properties.parameters.authFhirBaseUrl));
  assert.match(JSON.stringify(health.outputs.healthFhirEdgeState), /fhirViaFrontDoorEnabled is false: the FHIR base stays the stamp ingress URL/);
});

test('flag OFF in deploy-health: every deployment passes the flag; the service read, origin, approval, Front Door verify, lock and lock-verify are gated on it; lock state is not read; a notice says why', () => {
  const FLAG = /fhir_via_front_door == true/;
  const blockOf = (n) => stepScript(n).block;
  for (const n of [PLSREAD, FHIRVERIFY, 'Deploy health.bicep phase 3 (lock the public listener to Front Door)', LOCKVERIFY]) {
    // Breaks if the gate is dropped from one of them: that step would fail or claim a lock on a stamp that has none.
    assert.match(blockOf(n), FLAG, n);
  }
  // The origin and the approval inherit the gate through the service read (they require its ready output / the origin's outcome).
  assert.match(blockOf(PLSORIGIN), /steps\.fhirpls\.outputs\.ready == 'true'/);
  assert.match(blockOf(PLSAPPROVE), /steps\.fhirorigin\.outcome == 'success'/);
  for (const n of ['Bicep what-if', 'Deploy health.bicep', 'Deploy health.bicep phase 2 (TLS listener on the issued certificate, stamp PDP)']) {
    assert.match(stepScript(n).script, /fhirViaFrontDoorEnabled="\$\{FHIR_FD:-false\}"/, n);
    assert.match(blockOf(n), /FHIR_FD: \$\{\{ inputs\.fhir_via_front_door \}\}/, n);
  }
  assert.match(stepScript('Deploy health.bicep phase 3 (lock the public listener to Front Door)').script, /fhirViaFrontDoorEnabled=true/);
  // Lock-state step with the flag off: locked=false, NO estate read, a true notice, exit 0 (unlock_public_listener stays harmless either way).
  for (const unlock of ['false', 'true']) {
    const r = runStep(LOCKSTATE, { az: 'exit 9', files: lockFiles, env: { FHIR_FD: 'false', UNLOCK: unlock } });
    assert.equal(r.status, 0, r.out);
    assert.ok(r.outputs.split('\n').includes('locked=false'), r.outputs);
    assert.equal(r.calls, '', 'flag off must not read the estate');
    assert.match(r.out, /fhir_via_front_door is false/);
  }
  const note = blockOf('Note that the FHIR base is not served through Front Door');
  assert.match(note, /inputs\.fhir_via_front_door != true/);
  assert.match(note, /NOT locked/);
});

// #5591: the implementation.url check. Each test names the value that breaks it.
const META_FD = '{"resourceType":"CapabilityStatement","implementation":{"url":"https://lhds-fhir-dev01.z01.azurefd.net/t-demo/fhir"}}';
const META_OLD = '{"resourceType":"CapabilityStatement","implementation":{"url":"https://lhds-dev01-abc.centralus.cloudapp.azure.com/t-demo/fhir"}}';

test('fhir verify: with no verify tenant, implementation.url is reported NOT EXERCISED (impl_exercised=false, warning, summary); verified=true stays for /healthz only', () => {
  // Breaks if an unset tenant is silently treated as a pass of the implementation.url check.
  const r = runStep(FHIRVERIFY, { curl: curlFor({}), files: { 'temp/outputs.json': fdOutputs() } });
  assert.equal(r.status, 0, r.out);
  const lines = r.outputs.split('\n');
  assert.ok(lines.includes('verified=true'));
  assert.ok(lines.includes('impl_exercised=false'));
  assert.equal(lines.includes('impl_exercised=true'), false);
  assert.match(r.out, /::warning::NOT EXERCISED/);
  assert.match(r.summary, /implementation\.url: NOT EXERCISED/);
});

test('fhir verify: with a verify tenant, an engine still on the OLD host fails the step (verified=false), and the Front Door host passes with impl_exercised=true', () => {
  const env = { VERIFY_TENANT: 't-demo', IMPL_ATTEMPTS: '2' };
  const stale = runStep(FHIRVERIFY, { curl: curlFor({ meta: META_OLD }), env, files: { 'temp/outputs.json': fdOutputs() } });
  assert.notEqual(stale.status, 0, stale.out);
  assert.ok(stale.outputs.split('\n').includes('verified=false'));
  // The error names the engine's value and the Front Door value as two quoted fields; compare each exactly (breaks if either value is wrong or missing).
  const fields = /implementation\.url '([^']*)' but the FHIR base through Front Door is '([^']*)'/.exec(stale.out);
  assert.ok(fields, stale.out);
  assert.equal(fields[1], 'https://lhds-dev01-abc.centralus.cloudapp.azure.com/t-demo/fhir');
  assert.equal(fields[2], 'https://lhds-fhir-dev01.z01.azurefd.net/t-demo/fhir');
  const ok = runStep(FHIRVERIFY, { curl: curlFor({ meta: META_FD }), env, files: { 'temp/outputs.json': fdOutputs() } });
  assert.equal(ok.status, 0, ok.out);
  assert.ok(ok.outputs.split('\n').includes('verified=true') && ok.outputs.split('\n').includes('impl_exercised=true'));
});
