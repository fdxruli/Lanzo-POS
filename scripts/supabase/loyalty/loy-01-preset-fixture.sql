-- Run only on an authorized disposable PostgreSQL fixture after applying the
-- candidate migration and its dependencies. This script never inserts sales.
begin;
do $$
begin
  if private.loyalty_preset_reward_cents_v1(10000,8501,true,true) <> 0
    or private.loyalty_preset_reward_cents_v1(10000,8500,true,true) <> 100
    or private.loyalty_preset_reward_cents_v1(10000,7500,true,true) <> 200
    or private.loyalty_preset_reward_cents_v1(10000,6000,true,true) <> 300
    or private.loyalty_preset_reward_cents_v1(1999,1000,true,true) <> 59
    or private.loyalty_preset_reward_cents_v1(10000,null,true,true) <> 0
    or private.loyalty_preset_reward_cents_v1(10000,0,false,true) <> 0
    or private.loyalty_preset_reward_cents_v1(10000,0,true,null) <> 0 then
    raise exception 'LOYALTY_PRESET_FIXTURE_FAILED';
  end if;
end;
$$;
rollback;
