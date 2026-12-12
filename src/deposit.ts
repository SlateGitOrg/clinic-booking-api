export interface DepositRequest {
  bookingId: number;
  amountMinor: number;
  patientRef: string | null;
}

export type DepositResult = { ok: true; reference: string } | { ok: false; reason: string };

/** Card-deposit authorisation. A real adapter would call a payment provider. */
export interface DepositGateway {
  authorise(req: DepositRequest): Promise<DepositResult>;
  release(reference: string): Promise<void>;
}

/** Deterministic fake: declines any patient reference that starts with "declined". */
export class FakeDepositGateway implements DepositGateway {
  readonly released: string[] = [];

  async authorise(req: DepositRequest): Promise<DepositResult> {
    if (req.patientRef?.startsWith('declined')) {
      return { ok: false, reason: 'card declined' };
    }
    return { ok: true, reference: `fake-auth-${req.bookingId}-${req.amountMinor}` };
  }

  async release(reference: string): Promise<void> {
    this.released.push(reference);
  }
}
