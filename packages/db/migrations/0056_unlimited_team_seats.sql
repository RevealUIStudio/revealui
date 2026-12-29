-- Team seats are unlimited on every plan.
-- Keep the trigger and function from 0007, but make the function a no-op so
-- existing entitlement rows that still store legacy maxUsers no longer block
-- team members. No table or column changes. Stored rows are left unchanged.
CREATE OR REPLACE FUNCTION enforce_account_membership_seat_limit()
RETURNS trigger AS $$
BEGIN
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
