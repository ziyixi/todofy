import { useQueryClient } from '@tanstack/react-query';
import type { Directory, Program } from '@ziyixi/proto/api/ui/v1/program_pb';
import { newRequestId } from '@ziyixi/owner-client';
import { useMutation } from '@ziyixi/query-kit';
import { Button, Dialog, TextField, useKit } from '@ziyixi/ui-kit';
import { useState } from 'react';
import { changeProgram, createProgram, deleteProgram, errorMessage, rotateKey, stopProgram } from './api.ts';
import { GrantEditor } from './GrantEditor.tsx';
import { NOTHING, sameGrant, stillGiven, type Draft } from './grants.ts';

const TITLE_MAX = 80;

interface DialogProps {
  directory: Directory;
  /** The program to change; null for a new one. */
  program: Program | null;
  onClose: () => void;
  /** A key was made: this is the only time it can be shown. */
  onKey: (program: Program) => void;
}

/** Runs a change, tells what went wrong and `then` what it left, and reads the page again when it went well. */
function useChange<T>(change: () => Promise<T>, done: (result: T) => void, then = '') {
  const client = useQueryClient();
  const { toast } = useKit();
  return useMutation({
    mutationFn: change,
    onSuccess: async (result) => {
      await client.invalidateQueries();
      done(result);
    },
    onError: (error) => toast({ message: errorMessage(error) + then, tone: 'danger' }),
  });
}

interface ActionsProps extends Pick<DialogProps, 'onClose' | 'onKey'> {
  program: Program;
  /** Something above is changed and not saved: each action closes the window, and it would be lost. */
  unsaved: boolean;
}

/** What can be done to a program that is there. */
function Actions({ program, unsaved, onClose, onKey }: ActionsProps) {
  const { confirm } = useKit();
  const { name, title, stopped } = program;
  const stop = useChange(() => stopProgram(name, !stopped), onClose);
  const rotate = useChange(() => rotateKey(name), onKey, '。旧钥匙可能已经失效，请再换一次。');
  const remove = useChange(() => deleteProgram(name), onClose);
  const ask = async (question: string, body: string, confirmLabel: string, act: () => void) => {
    if (await confirm({ title: question, body, confirmLabel, danger: true })) act();
  };
  return (
    <div className="actions">
      <Button disabled={unsaved} onClick={() => stop.mutate()}>
        {stopped ? '重新启用' : '停用'}
      </Button>
      <Button
        disabled={unsaved}
        onClick={() =>
          void ask('换一把钥匙？', '旧钥匙马上失效，用它的程序要换上新的。', '换钥匙', () => rotate.mutate())
        }
      >
        换钥匙
      </Button>
      <Button
        kind="danger-quiet"
        disabled={unsaved}
        onClick={() =>
          void ask(`删除「${title}」？`, '它的钥匙马上失效。调用记录留到满 30 天。', '删除', () => remove.mutate())
        }
      >
        删除
      </Button>
      {unsaved ? <p className="quiet">上面的改动还没保存。先保存或取消，再做这几件事。</p> : null}
    </div>
  );
}

export function ProgramDialog({ directory, program, onClose, onKey }: DialogProps) {
  const [title, setTitle] = useState(program?.title ?? '');
  const [grant, setGrant] = useState(() => stillGiven(program?.grant ?? NOTHING, directory));
  // One for as long as the window is open: pressing again after a lost answer finds the program that was made.
  const [requestId] = useState(newRequestId);
  const draft: Draft = {
    title: title.trim(),
    grant: { readApps: grant.readApps, changeApps: grant.changeApps, methods: grant.methods },
  };
  const unsaved = draft.title !== program?.title || !sameGrant(draft.grant, program.grant ?? NOTHING);
  const save = useChange(
    () => (program === null ? createProgram(draft, requestId) : changeProgram(program.name, draft)),
    (saved) => (saved.key === '' ? onClose() : onKey(saved)),
  );
  return (
    <Dialog
      open
      size="l"
      title={program === null ? '新建程序' : program.title}
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose}>取消</Button>
          <Button kind="primary" disabled={draft.title === '' || save.isPending} onClick={() => save.mutate()}>
            {program === null ? '建好并给我钥匙' : '保存'}
          </Button>
        </>
      }
    >
      <div className="form">
        <TextField
          label="名字"
          value={title}
          onChange={setTitle}
          maxLength={TITLE_MAX}
          placeholder="比如：写代码的助手"
          data-autofocus
        />
        <section>
          <h3>它能做什么</h3>
          <p className="quiet">「看和改」不含下面单独列出的事：那些收不回来，或者会花钱、发出去，要一件一件勾。</p>
          <GrantEditor directory={directory} grant={grant} onChange={setGrant} />
        </section>
        {program === null ? null : <Actions program={program} unsaved={unsaved} onClose={onClose} onKey={onKey} />}
      </div>
    </Dialog>
  );
}
