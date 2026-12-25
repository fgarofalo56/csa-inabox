'use client';
/**
 * What the dataset editor shows when the dataset routes answer for want of item
 * access. Kept out of `foundry-sub-editors.tsx`, which is ratchet-frozen by
 * `scripts/ci/check-file-size.mjs`.
 */
import { MessageBar, MessageBarBody, MessageBarTitle } from '@fluentui/react-components';

/**
 * The `code` the dataset routes answer when the caller cannot read a dataset
 * item with this id (`app/api/items/dataset/_lib/dataset-item-scope.ts`, which
 * a client module cannot import because it builds a server response).
 */
export const DATASET_ITEM_NOT_FOUND = 'dataset_item_not_found';

/** Shown instead of the asset when the dataset routes refuse for want of item access. */
export function DatasetItemMappingNotice() {
  return (
    <MessageBar intent="warning" layout="multiline">
      <MessageBarBody>
        <MessageBarTitle>This data asset opens through a Loom dataset item</MessageBarTitle>
        Open the dataset item that created the asset, or ask its owner for access. A tenant admin can open a
        data asset by name.
      </MessageBarBody>
    </MessageBar>
  );
}
