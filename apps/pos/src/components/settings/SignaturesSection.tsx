import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { FileSignature, Loader2, RefreshCw } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { useIsAdmin } from '@/hooks/useIsAdmin';
import { describeApiError } from '@/lib/apiError';
import { formatDateTime } from '@/lib/format';
import { supabase } from '@/lib/supabase';
import { useUiStore } from '@/stores/uiStore';
import type { SignatureBacklogRow } from '@/types/pos';

/** Longueur imposée par le serveur (`pos_admin_require`). */
const REASON_MIN = 10;

async function fetchBacklog(): Promise<SignatureBacklogRow[]> {
  const { data, error } = await supabase.rpc('pos_signature_backlog');
  if (error) throw new Error(error.message);
  return (data ?? []) as SignatureBacklogRow[];
}

/**
 * Signatures Fiskaly (0.10.0, admin) : tickets non signés par caisse. Un ticket refusé 50 fois sort
 * de la file ; il y revient ici, avec un motif tracé au JET.
 */
export function SignaturesSection() {
  const { isAdmin } = useIsAdmin();
  const offline = useUiStore((s) => s.connectivity === 'offline');
  const toast = useUiStore((s) => s.toast);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const backlog = useQuery({
    queryKey: ['pos_signature_backlog'],
    queryFn: fetchBacklog,
    enabled: isAdmin,
    staleTime: 60_000,
  });

  if (!isAdmin) return null;

  const rows = backlog.data ?? [];
  const failed = rows.reduce((n, r) => n + Number(r.failed_count), 0);

  const requeue = async (): Promise<void> => {
    setBusy(true);
    try {
      const { data, error } = await supabase.rpc('pos_requeue_failed_signatures', {
        p_reason: reason.trim(),
      });
      if (error) throw new Error(error.message);
      toast({ title: `${Number(data ?? 0)} ticket(s) remis en file`, variant: 'success' });
      setReason('');
    } catch (e) {
      toast({
        title: 'Remise en file impossible',
        description: describeApiError(e),
        variant: 'danger',
      });
    } finally {
      setBusy(false);
      // Après une réponse perdue, seul le comptage relu dit si les tickets sont repartis.
      void backlog.refetch();
    }
  };

  return (
    <section
      className="flex flex-col gap-4 rounded-3xl border border-border bg-surface p-6 md:col-span-2"
      data-testid="signatures-section"
    >
      <div className="flex flex-wrap items-center gap-2">
        <FileSignature className="h-5 w-5 text-accent" />
        <h2 className="mr-auto text-xl font-semibold">Signatures Fiskaly</h2>
        <Button
          variant="ghost"
          size="touch"
          onClick={() => void backlog.refetch()}
          aria-label="Rafraîchir les signatures"
        >
          <RefreshCw className={backlog.isFetching ? 'h-5 w-5 animate-spin' : 'h-5 w-5'} />
        </Button>
      </div>
      <p className="text-sm text-muted">
        Les tickets en attente sont signés automatiquement. Un ticket refusé 50 fois passe en échec
        et n’est plus présenté : corriger la cause, puis le remettre en file.
      </p>
      {backlog.isError && <p className="text-danger">{describeApiError(backlog.error)}</p>}
      <div className="overflow-x-auto rounded-2xl border border-border">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Caisse</TableHead>
              <TableHead>En attente</TableHead>
              <TableHead>En échec</TableHead>
              <TableHead>Plus ancien</TableHead>
              <TableHead>Dernière erreur</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.map((r) => (
              <TableRow key={r.register_id} className="h-14" data-testid="signature-row">
                <TableCell className="font-medium">
                  {r.register_code} ({r.fiskaly_env})
                </TableCell>
                <TableCell data-testid="signature-pending">{r.pending_count}</TableCell>
                <TableCell
                  className={Number(r.failed_count) > 0 ? 'font-semibold text-danger' : undefined}
                  data-testid="signature-failed"
                >
                  {r.failed_count}
                </TableCell>
                <TableCell>{r.oldest_at ? formatDateTime(r.oldest_at) : '—'}</TableCell>
                <TableCell className="break-words text-sm">{r.last_error ?? '—'}</TableCell>
              </TableRow>
            ))}
            {backlog.data && rows.length === 0 && (
              <TableRow>
                <TableCell colSpan={5} className="py-8 text-center text-muted">
                  Tous les tickets sont signés.
                </TableCell>
              </TableRow>
            )}
          </TableBody>
        </Table>
      </div>
      {failed > 0 && (
        <div className="flex flex-col gap-2">
          <label htmlFor="signature-reason" className="text-sm font-medium">
            Motif de la remise en file ({REASON_MIN} caractères minimum)
          </label>
          <div className="flex flex-wrap gap-2">
            <Input
              id="signature-reason"
              className="min-w-64 flex-1"
              maxLength={200}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              disabled={busy}
              data-testid="signature-reason"
            />
            <Button
              size="touch"
              onClick={() => void requeue()}
              disabled={busy || offline || reason.trim().length < REASON_MIN}
              data-testid="signature-requeue"
            >
              {busy ? <Loader2 className="h-5 w-5 animate-spin" /> : null}
              Remettre {failed} ticket(s) en file
            </Button>
          </div>
        </div>
      )}
    </section>
  );
}
