import type { Program } from '@ziyixi/proto/api/ui/v1/program_pb';
import { Button, Dialog, useKit } from '@ziyixi/ui-kit';

/** The key, once: the app keeps no copy of it, so a press beside the window must not close it. */
export function KeyDialog({ program, onClose }: { program: Program; onClose: () => void }) {
  const { toast } = useKit();
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(program.key);
      toast({ message: '已复制', tone: 'ok' });
    } catch {
      toast({ message: '浏览器不让复制，请选中后自己复制', tone: 'danger' });
    }
  };
  const { origin } = window.location;
  return (
    <Dialog
      open
      buttonsOnly
      title={`「${program.title}」的钥匙`}
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose}>我存好了</Button>
          <Button kind="primary" onClick={() => void copy()}>
            复制
          </Button>
        </>
      }
    >
      <div className="form">
        <p>只显示这一次，现在就存好。它不会过期；丢了就换一把。</p>
        <code className="key">{program.key}</code>
        <p className="quiet">程序先问自己能做什么，再照着调用：</p>
        <pre className="sample">{`curl ${origin}/directory \\\n  -H "Authorization: Bearer $KEY"`}</pre>
        <p className="quiet">编程 agent 用 MCP 连接，权限一样：</p>
        <pre className="sample">{`${origin}/mcp`}</pre>
      </div>
    </Dialog>
  );
}
