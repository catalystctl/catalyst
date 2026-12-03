import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

import { ConfigValueInput } from '../tabs/ConfigValueInput';

/**
 * #416: the dynamic Configuration tab's boolean control was a bespoke checkbox
 * whose checked track/thumb were too close to the unchecked state to read. It
 * now uses the panel's shared Switch, which exposes a real switch role and
 * state to assistive tech and colours the track when on.
 */
describe('ConfigValueInput boolean switch', () => {
  afterEach(cleanup);

  it('renders a switch that reports its checked state and is named after the key', () => {
    const onValueChange = vi.fn();
    const view = render(
      <ConfigValueInput entry={{ key: 'enable-command-block', value: 'true', type: 'boolean' }} onValueChange={onValueChange} />,
    );
    const control = screen.getByRole('switch', { name: 'enable-command-block' });
    expect(control).toHaveAttribute('aria-checked', 'true');

    view.rerender(
      <ConfigValueInput entry={{ key: 'enable-command-block', value: 'false', type: 'boolean' }} onValueChange={onValueChange} />,
    );
    expect(screen.getByRole('switch', { name: 'enable-command-block' })).toHaveAttribute('aria-checked', 'false');
  });

  it('writes the string form of the toggle back to the config entry', () => {
    const onValueChange = vi.fn();
    render(
      <ConfigValueInput entry={{ key: 'spawn-protection', value: 'true', type: 'boolean' }} onValueChange={onValueChange} />,
    );
    fireEvent.click(screen.getByRole('switch', { name: 'spawn-protection' }));
    expect(onValueChange).toHaveBeenCalledWith('false');
  });

  it('falls back to a translated name for an unnamed key', () => {
    render(<ConfigValueInput entry={{ key: '', value: 'false', type: 'boolean' }} onValueChange={vi.fn()} />);
    expect(screen.getByRole('switch', { name: 'tabs.configuration.valuePlaceholder' })).toBeInTheDocument();
  });

  it('still renders a text/number input for non-boolean entries', () => {
    const onValueChange = vi.fn();
    const view = render(
      <ConfigValueInput entry={{ key: 'max-players', value: '20', type: 'number' }} onValueChange={onValueChange} />,
    );
    const input = screen.getByPlaceholderText('max-players');
    expect(input).toHaveAttribute('type', 'number');
    expect(input).toHaveValue(20);
    fireEvent.change(input, { target: { value: '40' } });
    expect(onValueChange).toHaveBeenCalledWith('40');

    view.rerender(
      <ConfigValueInput entry={{ key: 'motd', value: 'hi', type: 'string' }} onValueChange={onValueChange} />,
    );
    expect(screen.getByPlaceholderText('motd')).toHaveValue('hi');
  });
});
