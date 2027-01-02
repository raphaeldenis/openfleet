import { OpenFleetError } from '@openfleet/shared';
import { PROJECT_KEY } from './jiraIssues.js';
import { isPublicAddress } from './providerAddress.js';

/** What the daemon knows of a provider: the hosts it may reach, how to ask it whether a credential works, how to present the credential. Nothing here comes from a user. */
export interface IntegrationProvider {
  id: string;
  scheme: 'https' | 'http';
  port?: number;
  isHostAllowed: (host: string) => boolean;
  /** The one read-only path a probe asks. */
  healthPath: string;
  /** The read-only path of the issue search, for a provider whose issues the daemon polls. A provider without it is never polled. */
  issueSearchPath?: string;
  /** Whether a resource is one an integration of the provider may narrow to. Absent: any resource is. */
  isResourceAllowed?: (resource: string) => boolean;
  /** Which resolved addresses the provider may be reached at. Absent: public addresses only. */
  isAddressAllowed?: (address: string) => boolean;
  authorizationOf: (credential: string) => string;
}

export interface IntegrationProviderRegistry {
  ids: () => string[];
  find: (providerId: string) => IntegrationProvider | undefined;
}

const bearer = (credential: string): string => `Bearer ${credential}`;
const basic = (credential: string): string => `Basic ${Buffer.from(credential).toString('base64')}`;

/** The providers of the product. Jira Cloud reaches `<tenant>.atlassian.net` and takes `email:api_token` as its credential. */
export const shippedIntegrationProviders = (): IntegrationProvider[] => [
  { id: 'jira_cloud', scheme: 'https', isHostAllowed: (host) => host.endsWith('.atlassian.net') && host.length > '.atlassian.net'.length, healthPath: '/rest/api/3/myself', issueSearchPath: '/rest/api/3/search/jql', isResourceAllowed: (resource) => PROJECT_KEY.test(resource), authorizationOf: basic },
  { id: 'github', scheme: 'https', isHostAllowed: (host) => host === 'api.github.com', healthPath: '/rate_limit', authorizationOf: bearer },
];

export const createIntegrationProviderRegistry = (providers: IntegrationProvider[]): IntegrationProviderRegistry => {
  const providerById = new Map(providers.map((provider) => [provider.id, provider]));
  return { ids: () => [...providerById.keys()], find: (providerId) => providerById.get(providerId) };
};

const HOST_NAME = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/;

/** Returns the host in its canonical lower-case form, or throws integration_host_not_allowed: a bare host name only, which the provider itself allows. */
export const allowedHostOf = (provider: IntegrationProvider, host: string): string => {
  const canonicalHost = host.toLowerCase();
  const isBareHostName = HOST_NAME.test(canonicalHost);
  if (!isBareHostName || !provider.isHostAllowed(canonicalHost)) {
    throw new OpenFleetError('integration_host_not_allowed', `the host is not one the ${provider.id} provider may reach.`, { hint: 'give a bare host name of the provider: no scheme, port, path or user.' });
  }
  return canonicalHost;
};

export const isResourceRefusedBy = (provider: IntegrationProvider | undefined, resource: string | undefined): boolean =>
  resource !== undefined && provider?.isResourceAllowed?.(resource) === false;

export const isAddressAllowedFor = (provider: IntegrationProvider, address: string): boolean =>
  (provider.isAddressAllowed ?? isPublicAddress)(address);

export const originOf =(provider: IntegrationProvider, host: string): string => {
  const portSuffix = provider.port === undefined ? '' : `:${provider.port}`;
  return `${provider.scheme}://${host}${portSuffix}`;
};
