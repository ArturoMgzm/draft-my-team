DROP POLICY IF EXISTS "rooms readable by anyone with code" ON public.rooms;
DROP POLICY IF EXISTS "room_players readable" ON public.room_players;
REVOKE SELECT ON public.rooms FROM anon, authenticated;
REVOKE SELECT ON public.room_players FROM anon, authenticated;

CREATE OR REPLACE FUNCTION public.get_room(_code text)
RETURNS SETOF public.rooms LANGUAGE sql STABLE SECURITY DEFINER SET search_path = ''
AS $$ SELECT * FROM public.rooms WHERE code = upper(_code) LIMIT 1 $$;

CREATE OR REPLACE FUNCTION public.get_room_players(_code text)
RETURNS SETOF public.room_players LANGUAGE sql STABLE SECURITY DEFINER SET search_path = ''
AS $$ SELECT * FROM public.room_players WHERE room_code = upper(_code) ORDER BY joined_at $$;

REVOKE ALL ON FUNCTION public.get_room(text) FROM public;
REVOKE ALL ON FUNCTION public.get_room_players(text) FROM public;
GRANT EXECUTE ON FUNCTION public.get_room(text) TO anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.get_room_players(text) TO anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.ring_room_doorbell()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
DECLARE c text;
BEGIN
  IF TG_TABLE_NAME = 'rooms' THEN c := COALESCE(NEW.code, OLD.code);
  ELSE c := COALESCE(NEW.room_code, OLD.room_code); END IF;
  PERFORM realtime.send('{}'::jsonb, 'changed', 'room-' || c, false);
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION public.ring_room_doorbell() FROM public, anon, authenticated;

DROP TRIGGER IF EXISTS rooms_doorbell ON public.rooms;
CREATE TRIGGER rooms_doorbell AFTER INSERT OR UPDATE OR DELETE ON public.rooms
FOR EACH ROW EXECUTE FUNCTION public.ring_room_doorbell();
DROP TRIGGER IF EXISTS room_players_doorbell ON public.room_players;
CREATE TRIGGER room_players_doorbell AFTER INSERT OR UPDATE OR DELETE ON public.room_players
FOR EACH ROW EXECUTE FUNCTION public.ring_room_doorbell();