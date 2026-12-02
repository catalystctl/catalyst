/**
 * Execution-trust disclosure in the enable consent dialog (#378).
 *
 * A plugin that ships backend code is imported into the panel process, so the
 * capability grants listed in this dialog cannot constrain it. The dialog must
 * state that before the admin accepts, and must distinguish a frontend-only
 * plugin that loads nothing into the panel process.
 */
import { describe, expect, it, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { SafetyConsentDialog } from '../SafetyConsentDialog';
import type { PluginExecutionTrust } from '../../../../plugins/types';

const backendTrust: PluginExecutionTrust = {
  executionModel: 'in-process',
  fullProcessTrust: true,
  limitedTrustEnforceable: false,
  declaredRuntime: 'legacy',
  isolationRequested: false,
};

const frontendTrust: PluginExecutionTrust = {
  executionModel: 'frontend-only',
  fullProcessTrust: false,
  limitedTrustEnforceable: false,
  declaredRuntime: null,
  isolationRequested: false,
};

function renderDialog(execution: PluginExecutionTrust | null) {
  const onAccept = vi.fn();
  const onOpenChange = vi.fn();
  render(
    <SafetyConsentDialog
      pluginName="demo-plugin"
      displayName="Demo Plugin"
      author="Tests"
      version="1.0.0"
      requestedCapabilities={[
        {
          token: 'server.read',
          label: 'Read servers',
          description: 'View server details.',
          riskLevel: 'medium',
          source: 'builtin',
        },
      ]}
      execution={execution}
      permissionLabels={{ 'server.read': 'Read servers' }}
      open
      busy={false}
      onAccept={onAccept}
      onOpenChange={onOpenChange}
    />,
  );
  return { onAccept };
}

describe('SafetyConsentDialog — execution trust', () => {
  it('labels a backend plugin as fully trusted code in the panel process', () => {
    renderDialog(backendTrust);

    const panel = screen.getByTestId('plugin-consent-execution');
    expect(panel).toHaveAttribute('data-execution-model', 'in-process');
    expect(screen.getByText(/Full process trust/i)).toBeInTheDocument();
    // The grants below are explicitly not a sandbox.
    expect(screen.getByTestId('plugin-consent-grants-not-sandbox')).toHaveTextContent(
      /not a sandbox/i,
    );
    expect(screen.getByText(/native Node\.js API/i)).toBeInTheDocument();
  });

  it('requires the backend-specific acknowledgment before accepting', () => {
    const { onAccept } = renderDialog(backendTrust);

    expect(screen.getByTestId('plugin-safety-accept')).toBeDisabled();
    expect(screen.getByText(/backend code runs inside the panel process/i)).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('plugin-safety-checkbox'));
    fireEvent.click(screen.getByTestId('plugin-safety-accept'));
    expect(onAccept).toHaveBeenCalledTimes(1);
  });

  it('distinguishes a frontend-only plugin', () => {
    renderDialog(frontendTrust);

    const panel = screen.getByTestId('plugin-consent-execution');
    expect(panel).toHaveAttribute('data-execution-model', 'frontend-only');
    expect(screen.getByText(/Frontend only — no server-side code/i)).toBeInTheDocument();
    // No backend code → no "grants are not a sandbox" claim.
    expect(screen.queryByTestId('plugin-consent-grants-not-sandbox')).toBeNull();
    expect(screen.getByText(/runs only in the browser/i)).toBeInTheDocument();
  });

  it('warns when the manifest requested isolation the loader cannot provide', () => {
    renderDialog({ ...backendTrust, declaredRuntime: 'isolated', isolationRequested: true });

    expect(screen.getByText(/runtime="isolated"/i)).toBeInTheDocument();
  });

  it('falls back to the generic disclaimer when the server sent no trust data', () => {
    renderDialog(null);

    expect(screen.queryByTestId('plugin-consent-execution')).toBeNull();
    expect(screen.getByText(/not reviewed by Catalyst/i)).toBeInTheDocument();
    expect(
      screen.getByText(/I understand the risks of enabling this plugin/i),
    ).toBeInTheDocument();
  });
});