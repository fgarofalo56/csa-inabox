/** A hosted app runs user code: its own identity, and only the image Loom built for it. */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { deployApp, isOwnAppImage, readLoomAppsConfig } from '../loom-apps-client';

const ID = '/subscriptions/s/resourceGroups/rg/providers/Microsoft.ManagedIdentity/userAssignedIdentities/';
const prior = { ...process.env };
beforeEach(() => {
  Object.assign(process.env, {
    LOOM_CONTAINER_PLATFORM: 'containerApps', LOOM_SUBSCRIPTION_ID: 's', LOOM_ADMIN_RG: 'rg',
    LOOM_APPS_CAE_ID: '/cae', LOOM_APPS_ACR_LOGIN_SERVER: 'acr.azurecr.io',
    LOOM_APPS_UAMI_ID: `${ID}uami-loom-apps`, LOOM_MCP_UAMI_ID: `${ID}uami-loom-mcp`,
  });
});
afterEach(() => { process.env = { ...prior }; });

describe('app identity', () => {
  it('uses the apps identity', () => {
    expect(readLoomAppsConfig().appUamiId).toBe(`${ID}uami-loom-apps`);
  });
  it('never falls back to the MCP identity', () => {
    delete process.env.LOOM_APPS_UAMI_ID;
    expect(() => readLoomAppsConfig()).toThrow(/LOOM_APPS_UAMI_ID/);
  });
  it('refuses the MCP identity under the apps name, whatever the letter case', () => {
    process.env.LOOM_APPS_UAMI_ID = `${ID}UAMI-LOOM-MCP`;
    expect(() => readLoomAppsConfig()).toThrow(/LOOM_APPS_UAMI_ID/);
  });
});

describe('app image', () => {
  it('accepts the image built for the item', () => {
    expect(isOwnAppImage('acr.azurecr.io/loom-app-item-1:b1', 'item-1', 'acr.azurecr.io')).toBe(true);
  });
  it.each([
    ['another registry', 'docker.io/loom-app-item-1:b1'],
    ['a platform image', 'acr.azurecr.io/loom-console:latest'],
    ['the image of another item', 'acr.azurecr.io/loom-app-item-2:b1'],
    ['a longer item name', 'acr.azurecr.io/loom-app-item-10:b1'],
    ['no tag', 'acr.azurecr.io/loom-app-item-1:'],
    ['text after the tag', 'acr.azurecr.io/loom-app-item-1:b1/../x'],
  ])('refuses %s', (_n, image) => {
    expect(isOwnAppImage(image, 'item-1', 'acr.azurecr.io')).toBe(false);
  });
  it('deployApp refuses it before any Azure call', async () => {
    await expect(deployApp({ itemId: 'item-1', image: 'docker.io/x:1', targetPort: 80 } as any)).rejects.toThrow(/Loom built for it/);
  });
});
