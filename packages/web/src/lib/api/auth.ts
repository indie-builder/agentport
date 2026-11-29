import type { Account } from '@agentport/shared';
import type { ApiClient } from '../orpc.js';
import { rpc } from '../orpc.js';
import {
  type ApiOutput,
  byBody,
  byKey,
  byKeyBody,
  byOptQuery,
  byQuery,
  clientOptions,
} from './shared.js';

export type { Account, Role, RoleMatrix } from '@agentport/shared';
export type AccountPage = ApiOutput<ApiClient['auth']['accounts']['list']>;
export type PermissionCatalog = ApiOutput<ApiClient['auth']['permissions']>;
type CreateAccountInput = Omit<
  Parameters<ApiClient['auth']['accounts']['create']>[0]['body'],
  'restore'
> & { restore: boolean };

const a = rpc.auth;
const acc = a.accounts;

export default {
  me: () => a.me(),
  changePassword: (currentPassword: string, newPassword: string) =>
    a.changePassword({ body: { currentPassword, newPassword } }),
  login: (username: string, password: string) => a.login({ body: { username, password } }),
  logout: () => a.logout(),
  accounts: byOptQuery(acc.list),
  createAccount: (input: CreateAccountInput) => acc.create({ body: input }),
  updateAccount: byKeyBody('businessId', acc.update),
  setAccountStatus: (businessId: string, status: Account['status']) =>
    acc.status({ params: { businessId }, body: { status } }),
  resetAccountPassword: (businessId: string, password: string) =>
    acc.password({ params: { businessId }, body: { password } }),
  deleteAccount: byKey('businessId', acc.delete),
  setAccountRoles: (businessId: string, roleIds: string[]) =>
    acc.roles({ params: { businessId }, body: { roleIds } }),
  roles: (signal?: AbortSignal) => a.roles.list(undefined, clientOptions(signal)),
  permissions: (signal?: AbortSignal) => a.permissions(undefined, clientOptions(signal)),
  saveRoles: byBody(a.roles.replace),
  identities: byQuery(rpc.agents.identities),
};
