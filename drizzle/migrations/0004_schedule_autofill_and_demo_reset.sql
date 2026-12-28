CREATE OR REPLACE FUNCTION public.ensure_schedule(_days integer DEFAULT 14)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  _n integer := 0;
  _d integer := LEAST(GREATEST(COALESCE(_days, 14), 1), 30);
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.doctors d
    WHERE d.status = 'active'
      AND NOT EXISTS (
        SELECT 1 FROM public.schedule_slots s
        WHERE s.doctor_id = d.id AND s.slot_date = CURRENT_DATE + (_d - 1)
      )
  ) THEN
    RETURN 0;
  END IF;

  INSERT INTO public.schedule_slots (doctor_id, slot_date, slot_time, status)
  SELECT d.id, (CURRENT_DATE + g.i), t.slot_time, 'available'
  FROM public.doctors d
  CROSS JOIN generate_series(0, _d - 1) AS g(i)
  CROSS JOIN (VALUES ('09:00'::time), ('10:00'::time), ('11:00'::time), ('12:00'::time),
                     ('14:00'::time), ('15:00'::time), ('16:00'::time), ('17:00'::time)) AS t(slot_time)
  WHERE d.status = 'active'
  ON CONFLICT (doctor_id, slot_date, slot_time) DO NOTHING;
  GET DIAGNOSTICS _n = ROW_COUNT;
  RETURN _n;
END;
$$;

CREATE OR REPLACE FUNCTION public.reset_demo_data()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  _appts integer := 0;
  _calls integer := 0;
  _old integer := 0;
  _new integer := 0;
BEGIN
  DELETE FROM public.appointments WHERE status IN ('confirmed', 'cancelled');
  GET DIAGNOSTICS _appts = ROW_COUNT;
  DELETE FROM public.call_logs WHERE created_at <= now();
  GET DIAGNOSTICS _calls = ROW_COUNT;
  DELETE FROM public.schedule_slots WHERE slot_date < CURRENT_DATE;
  GET DIAGNOSTICS _old = ROW_COUNT;
  UPDATE public.schedule_slots SET status = 'available' WHERE status = 'booked';
  _new := public.ensure_schedule(14);
  RETURN jsonb_build_object('appointments', _appts, 'call_logs', _calls, 'old_slots', _old, 'new_slots', _new);
END;
$$;

REVOKE ALL ON FUNCTION public.ensure_schedule(integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.reset_demo_data() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ensure_schedule(integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.reset_demo_data() TO service_role;