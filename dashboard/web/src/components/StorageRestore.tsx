/** A Storage link opens this question. Only the owner can send it, with a passkey proof for this exact batch. */
import { Button, Dialog } from '@ziyixi/ui-kit';
import { APPS, appUrl } from '@ziyixi/ui-shell';
import { useRestoreStorageBatch } from '../api/queries';
import { appHash } from '../lib/registry';
import { errorMessage } from './PageRead';

const storage = APPS.find(({ id }) => id === 'storage');

export function StorageRestore({ batch }: { batch: string }) {
  const restore = useRestoreStorageBatch();
  const [namespace, manifest] = batch.split(':');
  const close = () => window.location.replace(appHash('storage'));
  return (
    <Dialog
      open
      title={restore.isSuccess ? '移回请求已排队' : '移回这批文件？'}
      onClose={close}
      buttonsOnly={restore.isPending}
      footer={
        <>
          <Button disabled={restore.isPending} onClick={close}>
            {restore.isSuccess ? '完成' : '取消'}
          </Button>
          {restore.isSuccess ? null : (
            <Button disabled={restore.isPending} kind="primary" onClick={() => restore.mutate(batch)}>
              {restore.isPending ? '正在确认…' : '确认移回'}
            </Button>
          )}
        </>
      }
    >
      <p>
        命名空间 <code>{namespace}</code>，批次 <code>{manifest}</code>
      </p>
      {restore.isSuccess ? (
        <p role="status">请求已排队。请在存储的回收站刷新，查看哪些文件已移回。</p>
      ) : (
        <p>请核对批次，再用通行密钥确认。移回后，这个应用会暂停清理。原位置已有同名文件时，旧文件会留在回收站。</p>
      )}
      {restore.isError ? <p role="alert">{errorMessage(restore.error)}</p> : null}
      {storage && !restore.isPending ? <a href={appUrl(storage, window.location, '/#step/trash')}>查看回收站</a> : null}
    </Dialog>
  );
}
