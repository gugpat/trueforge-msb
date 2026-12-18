'use client';

import { useQuery } from '@tanstack/react-query';

import { useServerQueryClient } from '../../server/queryClient.js';
import { queryKeys } from '../../server/queryKeys.js';
import { useSandboxEnvironmentServer } from '../../server/ServerContext.js';
import type { SandboxEnvironmentAgents } from '../../server/types.js';

/** Names of the agents using an environment; undefined while loading, failed, or when the host cannot list them. */
export function useEnvironmentAgents(name: string | undefined): SandboxEnvironmentAgents | undefined {
  const environmentServer = useSandboxEnvironmentServer();
  const queryClient = useServerQueryClient();
  const listAgents = environmentServer.listEnvironmentAgents;
  const query = useQuery(
    {
      queryKey: queryKeys.environments.agents(name ?? ''),
      queryFn: () => (listAgents === undefined ? { names: [], hiddenCount: 0 } : listAgents({ name: name ?? '' })),
      enabled: name !== undefined && listAgents !== undefined,
    },
    queryClient,
  );
  return query.data;
}
