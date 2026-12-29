import { parseEuroToCents } from '@pos/core';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { NumPad } from '@/components/ui/numpad';
import { formatEurCents } from '@/lib/format';

/** Découpage en cours : nombre de parts restantes, ou montant libre saisi (`input`). */
export interface SplitState {
  shares: number;
  input: string;
}

export const WHOLE_REMAINDER: SplitState = { shares: 1, input: '' };

/**
 * Montant (signé) du prochain paiement. La part est recalculée sur le reste : la dernière prend
 * exactement ce qui manque, sans centime perdu. `null` : montant saisi inutilisable.
 */
export function nextPaymentCents(remainingCents: number, split: SplitState | null): number | null {
  if (!split || remainingCents === 0) return remainingCents;
  const sign = Math.sign(remainingCents);
  const due = Math.abs(remainingCents);
  if (split.input !== '') {
    const typed = parseEuroToCents(split.input);
    return typed !== null && typed > 0 && typed <= due ? sign * typed : null;
  }
  return sign * Math.max(1, Math.round(due / split.shares));
}

export interface SplitAmountPanelProps {
  remainingCents: number;
  value: SplitState;
  onChange: (next: SplitState) => void;
  onClose: () => void;
}

const SHARES = [2, 3, 4];

/** Paiement multiple : montant du prochain paiement, avant le choix du moyen. */
export function SplitAmountPanel({
  remainingCents,
  value,
  onChange,
  onClose,
}: SplitAmountPanelProps) {
  const next = nextPaymentCents(remainingCents, value);
  const due = Math.abs(remainingCents);
  const type = (input: string): void => onChange({ shares: 1, input });

  return (
    <section
      className="grid grid-cols-2 gap-4 rounded-2xl border border-accent bg-bg p-4"
      aria-label="Paiement multiple"
      data-testid="split-panel"
    >
      <div className="flex flex-col gap-3">
        <label className="text-sm text-muted" htmlFor="split-amount">
          Montant du prochain paiement
        </label>
        <Input
          id="split-amount"
          inputMode="decimal"
          autoComplete="off"
          autoFocus
          className="h-14 text-2xl font-bold tabular"
          placeholder={formatEurCents(Math.abs(next ?? due))}
          value={value.input}
          onChange={(e) => type(e.target.value)}
          aria-invalid={next === null}
          data-testid="split-amount"
        />
        <div className="grid grid-cols-3 gap-2">
          {SHARES.map((n) => (
            <Button
              key={n}
              variant={value.input === '' && value.shares === n ? 'default' : 'secondary'}
              size="touch"
              disabled={due < n}
              aria-pressed={value.input === '' && value.shares === n}
              onClick={() => onChange({ shares: n, input: '' })}
              data-testid={`split-share-${n}`}
            >
              En {n}
            </Button>
          ))}
        </div>
        <Button
          variant="secondary"
          size="touch"
          onClick={() => onChange(WHOLE_REMAINDER)}
          data-testid="split-all"
        >
          Tout le reste
        </Button>
        {next === null ? (
          <p className="text-sm text-danger" role="alert" data-testid="split-error">
            Saisissez un montant entre 0,01 € et {formatEurCents(due)}.
          </p>
        ) : (
          <p className="text-sm text-muted" data-testid="split-summary">
            Choisissez le moyen pour {formatEurCents(Math.abs(next))}. Restera{' '}
            {formatEurCents(due - Math.abs(next))}.
          </p>
        )}
        <Button variant="ghost" size="touch" onClick={onClose} data-testid="split-close">
          Quitter le paiement multiple
        </Button>
      </div>
      <NumPad
        decimal
        onDigit={(d) => type(d === ',' && /[,.]/.test(value.input) ? value.input : value.input + d)}
        onBackspace={() => type(value.input.slice(0, -1))}
      />
    </section>
  );
}
