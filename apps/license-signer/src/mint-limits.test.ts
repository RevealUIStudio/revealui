import { generateKeyPairSync } from 'node:crypto';
import { validateLicenseKey } from '@revealui/core/license';
import { MAX_EXTRA_ROOT_DOMAINS } from '@revealui/core/license/mint-client';
import { describe, expect, it } from 'vitest';
import { type MintRequest, mintLicenseKey, mintRequestSchema } from './mint.js';

const { privateKey, publicKey } = generateKeyPairSync('ed25519', {
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

const request = (extraRootDomains: number): MintRequest => ({
  tier: 'pro',
  customerId: 'owner',
  perpetual: true,
  expiresInSeconds: null,
  extraRootDomains,
});

describe('signer extra root domain cap', () => {
  it('uses one cap across license checks', () => {
    expect(MAX_EXTRA_ROOT_DOMAINS).toBe(10_000);
  });

  it('signs a license at the cap', async () => {
    const parsed = mintRequestSchema.parse(request(MAX_EXTRA_ROOT_DOMAINS));
    const jwt = await mintLicenseKey(parsed, privateKey, publicKey);
    expect(await validateLicenseKey(jwt, publicKey)).toMatchObject({
      extraRootDomains: MAX_EXTRA_ROOT_DOMAINS,
    });
  });

  it.each(['pro', 'enterprise'] as const)('rejects a %s license over the cap', async (tier) => {
    const req = { ...request(MAX_EXTRA_ROOT_DOMAINS + 1), tier };
    expect(mintRequestSchema.safeParse(req).success).toBe(false);
    await expect(mintLicenseKey(req, privateKey, publicKey)).rejects.toThrow(
      'extraRootDomains must not exceed',
    );
  });
});
