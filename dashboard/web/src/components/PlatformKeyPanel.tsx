import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { api } from '../api/client';
import { usePlatformOpsKey } from '../api/queries';
import { attempt, ConfirmAction } from './OpsActions';
import { Button, Fact, Facts, Notice, Section, Time } from './ui';

/**
 * VPS 运维签名 (docs/design.md "VPS operations"), on Home's own page after the passkeys: the public key Home signs the
 * deployment daemon's operations with (platform.ops.v1, GetPlatformOpsKey), for the owner to install on the VPS. The
 * private key stays in HomeState and in no backup; a restored Home makes a new one, whose public key goes onto the VPS
 * again. Copying gives the key under its id as one JSON entry, the form the daemon's installed keys take.
 * 更换密钥 makes a new pair in place of the shown one, with the owner's passkey for exactly that key
 * (RotatePlatformOpsKey): the daemon refuses Home until the new public key is installed.
 */
export function PlatformKeyPanel({ now }: { now: Date }) {
  const key = usePlatformOpsKey();
  const client = useQueryClient();
  const [copied, setCopied] = useState<'done' | 'failed' | null>(null);
  const { key_id: keyId, public_key: publicKey, created_at: createdAt } = key.data ?? {};
  const shown = keyId && publicKey ? { keyId, publicKey, createdAt } : null;
  const copy = (text: string) => {
    navigator.clipboard.writeText(text).then(
      () => setCopied('done'),
      () => setCopied('failed'),
    );
  };
  return (
    <Section
      id="platform-key"
      title="VPS 运维签名"
      note="Home 用这把密钥给发往 VPS 的运维操作签名。私钥只留在 Home，不进备份；公钥装到 VPS 上之后，操作才会被接受。从备份恢复后 Home 会换一把新密钥，需要重新安装公钥。"
    >
      {key.isPending ? <p className="small muted">读取中…</p> : null}
      {key.isError ? <Notice tone="warn">暂时读不到公钥：{key.error.message}</Notice> : null}
      {shown ? (
        <>
          <Facts>
            <Fact label="密钥编号">
              <code>{shown.keyId}</code>
            </Fact>
            <Fact label="公钥">
              <code className="wrap">{shown.publicKey}</code>
            </Fact>
            {shown.createdAt ? (
              <Fact label="生成时间">
                <Time iso={shown.createdAt} now={now} />
              </Fact>
            ) : null}
          </Facts>
          <div className="cluster">
            <Button onClick={() => copy(JSON.stringify({ [shown.keyId]: shown.publicKey }))}>复制公钥</Button>
            <span className="small muted" role="status">
              {copied === 'done' ? '已复制' : copied === 'failed' ? '复制失败，请手动选中公钥' : ''}
            </span>
          </div>
          <ConfirmAction
            label="更换密钥"
            title="更换 VPS 运维签名密钥"
            purpose={{ kind: 'rotate_platform_ops_key', key_id: shown.keyId }}
            run={(proof) =>
              attempt(async () => {
                client.setQueryData(['platformOpsKey'], await api.rotatePlatformOpsKey(proof ?? ''));
                setCopied(null);
              })
            }
            done="已换成新密钥：把新公钥装到 VPS，再删掉旧的那把。"
          >
            <p>
              Home 会生成一把新密钥，旧密钥 <code>{shown.keyId}</code> 立刻停用。新公钥装到 VPS 并重启 platform-runtime
              之前，VPS 运维操作都会被拒绝。
            </p>
          </ConfirmAction>
        </>
      ) : null}
    </Section>
  );
}
