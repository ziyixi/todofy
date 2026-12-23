/** A namespace's settings from its application page or after the owner moved a batch back. */
import { Namespace_Tier as Tier, NamespaceSchema, type Namespace } from '@ziyixi/proto/storage/ui/v1/overview_pb';
import { create } from '@ziyixi/proto/protobuf';
import { checkbox } from '@ziyixi/ui-dom';
import { api } from '../api.ts';
import type { Page } from '../page.ts';

export const quotaOf = (page: Page, namespace: string): Namespace | undefined =>
  page.model.overview.quota?.namespaces.find((each) => each.name === `namespaces/${namespace}`);

export function updateNamespace(
  page: Page,
  namespace: string,
  value: { tier: Tier } | { cleanupEnabled: boolean },
  done: string,
): void {
  const tier = quotaOf(page, namespace)?.tier === Tier.A ? Tier.A : Tier.B;
  void page.act(
    () =>
      api.updateNamespace({
        namespace: create(NamespaceSchema, { name: `namespaces/${namespace}`, tier, ...value }),
        updateMask: { paths: ['tier' in value ? 'tier' : 'cleanup_enabled'] },
      }),
    done,
  );
}

export const cleanupSwitch = (page: Page, namespace: string, text: string): HTMLLabelElement =>
  checkbox({
    checked: quotaOf(page, namespace)?.cleanupEnabled === true,
    text,
    onChange: (checked) =>
      updateNamespace(
        page,
        namespace,
        { cleanupEnabled: checked },
        `“${page.name(namespace)}”的清理已${checked ? '打开' : '关闭'}。`,
      ),
  });
