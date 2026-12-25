import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import AIConfig from '../AIConfig';
import PluginConfig from '../PluginConfig';

const mocks = vi.hoisted(() => ({
  permissions: {
    isSuperAdmin: false,
    isTenantAdmin: false,
    isCustomerAdmin: false,
    isCustomerUser: false,
    isAdminRole: false,
  },
  listConfigAssignments: vi.fn(),
  getConfigAssignment: vi.fn(),
  assignConfig: vi.fn(),
  getUserConfig: vi.fn(),
  saveUserConfig: vi.fn(),
  listTirePlugins: vi.fn(),
  updateTirePlugin: vi.fn(),
}));

vi.mock('react-i18next', () => {
  const t = (key: string) => key;
  return { useTranslation: () => ({ t }) };
});

vi.mock('@/hooks/usePermission', () => ({ usePermission: () => mocks.permissions }));
vi.mock('@/services/config', () => ({
  getConfigsByCategory: vi.fn().mockResolvedValue([]),
  batchUpdateConfigs: vi.fn(),
  validateLlmConnection: vi.fn(),
}));
vi.mock('@/services/tire', () => ({
  listLlmProviders: vi.fn().mockResolvedValue([]),
  createLlmProvider: vi.fn(),
  updateLlmProvider: vi.fn(),
  deleteLlmProvider: vi.fn(),
  validateLlmProvider: vi.fn(),
  listConfigAssignments: mocks.listConfigAssignments,
  getConfigAssignment: mocks.getConfigAssignment,
  assignConfig: mocks.assignConfig,
  unassignConfig: vi.fn(),
  getUserConfig: mocks.getUserConfig,
  saveUserConfig: mocks.saveUserConfig,
  getResolvedConfig: vi.fn().mockResolvedValue({ llmSource: 'global', tireSource: 'global' }),
  listTirePlugins: mocks.listTirePlugins,
  updateTirePlugin: mocks.updateTirePlugin,
  createTirePlugin: vi.fn(),
  deleteTirePlugin: vi.fn(),
}));

const configuredPlaceholder = 'common.configured · common.keepEmptyToKeepValue';

beforeEach(() => {
  vi.clearAllMocks();
  mocks.permissions.isTenantAdmin = false;
  mocks.permissions.isAdminRole = false;
  mocks.permissions.isCustomerUser = false;
  mocks.listConfigAssignments.mockResolvedValue([]);
  mocks.listTirePlugins.mockResolvedValue([]);
});

it('shows the stored assignment key as a placeholder and submits only a new key', async () => {
  mocks.permissions.isTenantAdmin = true;
  mocks.permissions.isAdminRole = true;
  const assignment = { customerId: 'customer-a', tireApiKeys: { OTX_API_KEY: '••••••' } };
  mocks.listConfigAssignments.mockResolvedValue([assignment]);
  mocks.getConfigAssignment.mockResolvedValue(assignment);
  mocks.assignConfig.mockResolvedValue({});

  render(<AIConfig />);
  fireEvent.click(await screen.findByRole('button', { name: 'common.edit' }));
  const dialog = within(await screen.findByRole('dialog'));
  const storedKey = dialog.getByLabelText('OTX_API_KEY');
  expect(storedKey).toHaveValue('');
  expect(storedKey).toHaveAttribute('placeholder', configuredPlaceholder);

  fireEvent.change(dialog.getByLabelText('VT_API_KEY'), { target: { value: 'new-key' } });
  fireEvent.click(dialog.getByRole('button', { name: 'common.save' }));
  await waitFor(() => expect(mocks.assignConfig).toHaveBeenCalledWith('customer-a', expect.objectContaining({
    tireApiKeys: { VT_API_KEY: 'new-key' },
  })));
});

it('preserves loaded personal switches and submits no masked keys', async () => {
  mocks.permissions.isCustomerUser = true;
  mocks.getUserConfig.mockResolvedValue({
    userId: 7,
    useOwnLlm: true,
    useOwnTire: true,
    tireApiKeys: { OTX_API_KEY: '••••••' },
  });
  mocks.saveUserConfig.mockResolvedValue({});

  render(<AIConfig />);
  const storedKey = await screen.findByPlaceholderText(configuredPlaceholder);
  expect(storedKey).toHaveValue('');
  expect(screen.getAllByRole('switch')).toHaveLength(2);
  screen.getAllByRole('switch').forEach((element) => expect(element).toBeChecked());

  fireEvent.click(screen.getByRole('button', { name: /aiConfig\.saveMyConfig$/ }));
  await waitFor(() => expect(mocks.saveUserConfig).toHaveBeenCalledWith(expect.objectContaining({
    useOwnLlm: true,
    useOwnTire: true,
    tireApiKeys: {},
  })));
});

it('omits a whitespace-only custom plugin key when editing', async () => {
  mocks.permissions.isTenantAdmin = true;
  mocks.permissions.isAdminRole = true;
  mocks.listTirePlugins.mockResolvedValue([{
    id: 11,
    name: 'Sample plugin',
    slug: 'sample',
    pluginUrl: 'https://example.invalid',
    hasApiKey: true,
    apiKey: '••••••',
  }]);
  mocks.updateTirePlugin.mockResolvedValue({});

  render(<PluginConfig />);
  fireEvent.click(await screen.findByRole('button', { name: 'common.edit' }));
  const dialog = within(await screen.findByRole('dialog'));
  const key = dialog.getByLabelText('API Key');
  expect(key).toHaveValue('');
  fireEvent.change(key, { target: { value: '   ' } });
  fireEvent.click(dialog.getByRole('button', { name: 'common.save' }));

  await waitFor(() => expect(mocks.updateTirePlugin).toHaveBeenCalledTimes(1));
  expect(mocks.updateTirePlugin.mock.calls[0][0]).toBe(11);
  expect(mocks.updateTirePlugin.mock.calls[0][1]).not.toHaveProperty('apiKey');
});
