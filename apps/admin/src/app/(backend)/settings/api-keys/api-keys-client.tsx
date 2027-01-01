'use client';

const SAVED_FEEDBACK_MS = 2_000;

import { Button, IconCheck, Input, Select, TextLink } from '@revealui/presentation';
import { Field, Label } from '@revealui/presentation/client';
import { useEffect, useState } from 'react';
import { LicenseGate } from '@/lib/components/LicenseGate';
import {
  CAPABILITY_CLASS_ORDER,
  formatAdapterLabel,
  type Provider,
  type ProviderInfo,
} from '@/lib/settings/api-key-providers';
import { apiFetch } from '@/lib/utils/csrf';

interface ApiKeysPageClientProps {
  /** Providers to offer — already filtered for this deployment (server-resolved). */
  providers: ProviderInfo[];
  /** True on a hosted (serverless) deployment; false on self-hosted. */
  isHosted: boolean;
}

export default function ApiKeysPageClient({ providers, isHosted }: ApiKeysPageClientProps) {
  const [provider, setProvider] = useState<Provider>(providers[0]?.id ?? 'anthropic');
  const [apiKey, setApiKey] = useState('');
  const [showKey, setShowKey] = useState(false);
  const [saved, setSaved] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [currentProvider, setCurrentProvider] = useState<string | null>(null);
  const [currentKeyHint, setCurrentKeyHint] = useState<string | null>(null);

  // Load existing key metadata from server on mount
  useEffect(() => {
    fetch('/api/user/api-keys')
      .then((r) => (r.ok ? r.json() : null))
      .then((data: { provider: string; keyHint: string | null } | null) => {
        if (data) {
          setCurrentProvider(data.provider);
          setCurrentKeyHint(data.keyHint);
          if (providers.some((entry) => entry.id === data.provider)) {
            setProvider(data.provider as Provider);
          }
        }
      })
      .catch(() => {
        // Swallow fetch errors  -  API key metadata is non-critical
      });
  }, [providers]);

  async function handleSave() {
    if (!apiKey.trim()) return;
    setSaveError(null);
    try {
      const res = await apiFetch('/api/user/api-keys', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ provider, key: apiKey.trim() }),
      });
      if (res.ok) {
        const data = (await res.json()) as { provider: string; keyHint: string };
        setCurrentProvider(data.provider);
        setCurrentKeyHint(data.keyHint);
        setApiKey('');
        setSaved(true);
        setTimeout(() => setSaved(false), SAVED_FEEDBACK_MS);
      } else {
        // empty-catch-ok: JSON-parse fallback for an error-response body; `{}` is the safe shape so `data.error` evaluates to undefined and the UI falls back to the generic error text below.
        const data = (await res.json().catch(() => ({}))) as { error?: string };
        setSaveError(
          data.error ?? 'Failed to save key. Contact support@revealui.com if this persists.',
        );
      }
    } catch {
      setSaveError('Unable to reach the server. Please check your connection and try again.');
    }
  }

  async function handleClear() {
    setSaveError(null);
    try {
      await apiFetch('/api/user/api-keys', { method: 'DELETE' });
      setApiKey('');
      setCurrentProvider(null);
      setCurrentKeyHint(null);
      setSaved(false);
    } catch {
      setSaveError('Unable to reach the server. Please check your connection and try again.');
    }
  }

  const activeProviderInfo = providers.find((p) => p.id === provider);
  const configuredProvider = providers.find((p) => p.id === currentProvider);

  return (
    <LicenseGate feature="ai" allowFreeBuiltinAgents>
      <div className="min-h-screen">
        <div className="p-4 sm:p-6 max-w-lg">
          {/* Status banner */}
          {currentProvider && (
            <div className="mb-6 flex items-center gap-2 rounded-lg border border-success/30 bg-success/10 px-4 py-3 text-sm text-success">
              <span className="h-2 w-2 rounded-full bg-success" />
              {configuredProvider ? formatAdapterLabel(configuredProvider) : currentProvider} key
              configured{currentKeyHint ? ` (${currentKeyHint})` : ''}. Agent tasks will use it.
            </div>
          )}

          {/* Error banner */}
          {saveError && (
            <div
              role="alert"
              className="mb-6 rounded-lg border border-error/30 bg-error/10 px-4 py-3 text-sm text-error"
            >
              {saveError}
              {saveError.toLowerCase().includes('mfa') ? (
                <>
                  {' '}
                  <TextLink href="/settings/security">Turn on MFA in Security</TextLink>
                </>
              ) : null}
            </div>
          )}

          <div className="rounded-xl border border-border bg-card p-5">
            <h1 className="text-base font-semibold text-foreground">Inference</h1>
            <p className="mt-1 text-sm text-muted-foreground">
              The class is the kind of model. The name is the adapter we use to reach it. We store
              your key encrypted and only use it on the server when an agent task runs.
            </p>
            {isHosted && (
              <p className="mt-1 text-xs text-muted-foreground">
                This is a hosted deployment, so local adapters (custom on-box setups) are not
                listed.
              </p>
            )}

            <div className="mt-5 flex flex-col gap-4">
              {/* Provider selector */}
              <Field>
                <Label className="block text-xs font-medium text-muted-foreground mb-1.5">
                  Adapter
                </Label>
                <Select
                  value={provider}
                  onChange={(e) => {
                    setProvider(e.target.value as Provider);
                    setApiKey('');
                    setShowKey(false);
                  }}
                >
                  {CAPABILITY_CLASS_ORDER.map((capability) => {
                    const group = providers.filter((entry) => entry.capability === capability);
                    if (group.length === 0) return null;
                    return (
                      <optgroup key={capability} label={capability}>
                        {group.map((entry) => (
                          <option key={entry.id} value={entry.id}>
                            {formatAdapterLabel(entry)}
                          </option>
                        ))}
                      </optgroup>
                    );
                  })}
                </Select>
              </Field>

              {/* API key input */}
              <Field>
                <Label className="block text-xs font-medium text-muted-foreground mb-1.5">
                  API Key
                  {activeProviderInfo && (
                    <a
                      href={activeProviderInfo.docsUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="ml-2 text-muted-foreground hover:text-foreground transition-colors"
                    >
                      Get key ↗
                    </a>
                  )}
                </Label>
                <div className="relative">
                  <Input
                    type={showKey ? 'text' : 'password'}
                    value={apiKey}
                    onChange={(e) => setApiKey(e.target.value)}
                    placeholder={activeProviderInfo?.placeholder ?? ''}
                    className="pr-16 font-mono"
                  />
                  <Button
                    type="button"
                    appearance="ghost"
                    variant="neutral"
                    size="sm"
                    onClick={() => setShowKey((v) => !v)}
                    className="absolute right-2.5 top-1/2 h-auto -translate-y-1/2 px-1 py-0.5 text-xs text-muted-foreground hover:bg-transparent hover:text-foreground"
                  >
                    {showKey ? 'hide' : 'show'}
                  </Button>
                </div>
              </Field>

              {/* Actions */}
              <div className="flex items-center gap-2 pt-1">
                <Button
                  type="button"
                  variant="brand"
                  onClick={handleSave}
                  disabled={!apiKey.trim()}
                >
                  {saved ? (
                    <span className="inline-flex items-center gap-1.5">
                      <IconCheck size="sm" />
                      Saved
                    </span>
                  ) : (
                    'Save Key'
                  )}
                </Button>
                {currentProvider && (
                  <Button
                    type="button"
                    appearance="outline"
                    variant="neutral"
                    onClick={handleClear}
                  >
                    Clear
                  </Button>
                )}
              </div>
            </div>
          </div>
        </div>
      </div>
    </LicenseGate>
  );
}
