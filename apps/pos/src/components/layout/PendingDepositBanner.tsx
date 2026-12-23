import { useState } from 'react';
import { AlertTriangle } from 'lucide-react';
import { DepositDialog } from '@/components/payment/DepositDialog';
import { Button } from '@/components/ui/button';
import { formatEurCents } from '@/lib/format';
import { useCartStore } from '@/stores/cartStore';
import { usePendingDepositStore } from '@/stores/pendingDepositStore';
import type { DepositTarget } from '@/stores/pendingDepositStore';

/** Bandeau « acompte à terminer » : reste affiché tant que le serveur n'a pas confirmé. */
export function PendingDepositBanner() {
  const pending = usePendingDepositStore((s) => s.pending);
  const paying = useCartStore((s) => s.locked);
  const [target, setTarget] = useState<DepositTarget | null>(null);
  return (
    <>
      {pending && (
        <div
          className="flex h-11 shrink-0 items-center gap-3 border-b border-warning bg-warning/10 px-4 text-sm font-semibold text-warning"
          role="status"
          data-testid="pending-deposit-banner"
        >
          <AlertTriangle className="h-4 w-4 shrink-0" />
          <span className="truncate">
            {pending.target.kind === 'refund' ? 'Remboursement d’acompte' : 'Acompte'} de{' '}
            {formatEurCents(pending.amount_cents)} à terminer · {pending.target.customerName}
          </span>
          <Button
            size="sm"
            variant="secondary"
            className="ml-auto"
            disabled={paying}
            onClick={() => setTarget(pending.target)}
            data-testid="pending-deposit-resume"
          >
            Terminer
          </Button>
        </div>
      )}
      <DepositDialog target={target} onOpenChange={(o) => !o && setTarget(null)} />
    </>
  );
}
