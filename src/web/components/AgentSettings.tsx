import { useEffect, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { Mailbox } from "../../shared/types";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { deleteMailbox } from "../api";
import { InboxIcon, TrashIcon } from "./Icons";
import {
  SettingsBlock,
  SettingsHeader,
  SettingsPage,
  SettingsPanel,
} from "./SettingsNavigation";

export function AgentSettings(props: {
  mailboxes: Mailbox[];
  mailboxId: number | null;
  onSelectMailbox: (id: number) => void;
  onMailboxDeleted: (nextMailboxId: number | null) => void;
  onOpenGeneral: () => void;
  onBack: () => void;
}) {
  const queryClient = useQueryClient();
  const [deleteInboxOpen, setDeleteInboxOpen] = useState(false);
  const [deleteInboxConfirmation, setDeleteInboxConfirmation] = useState("");

  const selectedMailboxId = props.mailboxId;
  const mailbox = props.mailboxes.find((item) => item.id === selectedMailboxId) ?? null;

  useEffect(() => {
    setDeleteInboxOpen(false);
    setDeleteInboxConfirmation("");
  }, [mailbox]);

  const removeMailbox = useMutation({
    mutationFn: (input: { id: number; address: string }) =>
      deleteMailbox(input.id, deleteInboxConfirmation),
    onSuccess: async (_, deleted) => {
      const remainingMailboxes = props.mailboxes.filter((item) => item.id !== deleted.id);
      queryClient.setQueryData<Mailbox[]>(["mailboxes"], remainingMailboxes);
      queryClient.removeQueries({ queryKey: ["threads"] });
      queryClient.removeQueries({ queryKey: ["thread"] });
      setDeleteInboxOpen(false);
      setDeleteInboxConfirmation("");
      props.onMailboxDeleted(remainingMailboxes[0]?.id ?? null);
      await queryClient.invalidateQueries({ queryKey: ["mailboxes"] });
    },
  });

  return (
    <div className="flex h-full min-w-0 flex-col bg-canvas">
      <SettingsHeader
        active="inboxes"
        onBack={props.onBack}
        onOpenGeneral={props.onOpenGeneral}
        onOpenInboxes={() => undefined}
      />

      <SettingsPage>
        {mailbox ? (
          <>
            <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
              <div className="min-w-0 flex-1 sm:max-w-sm">
                <MailboxSelect
                  mailboxes={props.mailboxes}
                  selectedMailboxId={selectedMailboxId}
                  onSelect={props.onSelectMailbox}
                />
              </div>
              <p className="text-xs text-muted-foreground">
                New inboxes are created automatically when emails arrive.
              </p>
            </div>

            <SettingsBlock id="danger-zone-heading" title="Danger zone">
              <SettingsPanel className="border-destructive/25">
                <div className="flex flex-col gap-3 px-4 py-4 sm:flex-row sm:items-center sm:justify-between sm:px-5">
                  <div className="min-w-0">
                    <p className="text-[13.5px] font-medium text-foreground">Delete inbox</p>
                    <p className="mt-1 break-words text-[13px] leading-5 text-muted-foreground">
                      Permanently deletes {mailbox.address} and all of its conversations.
                    </p>
                  </div>
                  <Button
                    variant="destructive"
                    className="self-start sm:self-auto"
                    onClick={() => {
                      removeMailbox.reset();
                      setDeleteInboxConfirmation("");
                      setDeleteInboxOpen(true);
                    }}
                  >
                    <TrashIcon className="h-3.5 w-3.5" />
                    Delete inbox
                  </Button>
                </div>
              </SettingsPanel>
            </SettingsBlock>
          </>
        ) : (
          <SettingsPanel>
            <div className="flex flex-col items-center px-6 py-12 text-center">
              <span className="flex h-10 w-10 items-center justify-center rounded-full bg-muted text-muted-foreground">
                <InboxIcon className="h-[18px] w-[18px]" />
              </span>
              <p className="mt-3 text-[13px] font-medium text-foreground">No inboxes yet</p>
              <p className="mt-1 max-w-sm text-[12.5px] text-muted-foreground">
                Inboxes are created automatically as soon as an email arrives through Cloudflare Email Routing.
              </p>
            </div>
          </SettingsPanel>
        )}
      </SettingsPage>

      <Dialog
        open={deleteInboxOpen}
        onOpenChange={(open) => {
          if (removeMailbox.isPending) return;
          setDeleteInboxOpen(open);
          if (!open) {
            setDeleteInboxConfirmation("");
            removeMailbox.reset();
          }
        }}
      >
        <DialogContent showCloseButton={!removeMailbox.isPending} className="sm:max-w-md">
          <form
            className="grid gap-4"
            onSubmit={(event) => {
              event.preventDefault();
              if (
                mailbox &&
                deleteInboxConfirmation === mailbox.address &&
                !removeMailbox.isPending
              ) {
                removeMailbox.mutate({ id: mailbox.id, address: mailbox.address });
              }
            }}
          >
            <DialogHeader>
              <DialogTitle className="break-words">Delete {mailbox?.address}?</DialogTitle>
              <DialogDescription>
                This permanently deletes all of its conversations and messages. This can’t be undone.
              </DialogDescription>
            </DialogHeader>

            {mailbox && (
              <Field label={`Type ${mailbox.address} to confirm`}>
                <Input
                  value={deleteInboxConfirmation}
                  onChange={(event) => {
                    setDeleteInboxConfirmation(event.target.value);
                    if (removeMailbox.isError) removeMailbox.reset();
                  }}
                  autoComplete="off"
                  autoFocus
                  disabled={removeMailbox.isPending}
                  aria-invalid={removeMailbox.isError}
                />
              </Field>
            )}

            {removeMailbox.isError && (
              <p className="text-sm text-destructive" role="alert">
                {removeMailbox.error instanceof Error
                  ? removeMailbox.error.message
                  : "Couldn’t delete this inbox"}
              </p>
            )}

            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                onClick={() => setDeleteInboxOpen(false)}
                disabled={removeMailbox.isPending}
              >
                Cancel
              </Button>
              <Button
                type="submit"
                variant="destructive"
                disabled={
                  !mailbox ||
                  deleteInboxConfirmation !== mailbox.address ||
                  removeMailbox.isPending
                }
              >
                {removeMailbox.isPending ? "Deleting…" : "Delete inbox"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}

function MailboxSelect(props: {
  mailboxes: Mailbox[];
  selectedMailboxId: number | null;
  onSelect: (id: number) => void;
}) {
  return (
    <Select
      value={props.selectedMailboxId === null ? undefined : String(props.selectedMailboxId)}
      onValueChange={(value) => props.onSelect(Number(value))}
    >
      <SelectTrigger className="h-9 w-full bg-background text-sm" aria-label="Inbox to configure">
        <SelectValue placeholder="Choose inbox" />
      </SelectTrigger>
      <SelectContent>
        {props.mailboxes.map((item) => (
          <SelectItem key={item.id} value={String(item.id)}>
            {item.address}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

function Field(props: { label: string; children: React.ReactNode }) {
  return (
    <label className="block">
      <span className="text-[13px] font-medium text-foreground">{props.label}</span>
      <span className="mt-1.5 block">{props.children}</span>
    </label>
  );
}
