-- Proposed migration: enforce unique active appointment slot per doctor/date/time.
-- NOTE: Before applying to production, deduplicate/cancel the 5 existing legacy
-- duplicate (doctor_id, date, time) rows in `appointments`.

CREATE UNIQUE INDEX IF NOT EXISTS idx_appointments_unique_active_slot
ON public.appointments (doctor_id, date, time)
WHERE status IS DISTINCT FROM 'Cancelled';

