import { queryOptions } from "@tanstack/react-query";
import { profileApi } from "../services/api/profile";
import { qk } from "../lib/queryKeys";

/** Shared profile query used by useProfile and the app shell observer (F13). */
export const profileQueryOptions = queryOptions({
  queryKey: qk.profile(),
  queryFn: profileApi.getProfile,
  staleTime: 60_000,
  refetchOnWindowFocus: false,
});
