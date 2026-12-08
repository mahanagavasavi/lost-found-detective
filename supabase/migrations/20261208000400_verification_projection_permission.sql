begin;

-- Verification RPCs run with the caller's privileges and call this helper.
grant execute on function public.project_user_verification(text, uuid) to service_role;

commit;
