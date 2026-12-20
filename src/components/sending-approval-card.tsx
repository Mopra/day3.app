"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { OrbitLoader } from "@/components/ui/orbit-loader";
import { Textarea } from "@/components/ui/textarea";
import { useApi } from "@/lib/api";
import { formatDate } from "@/lib/format";
import {
  APPROVAL_USE_CASE_MAX,
  APPROVAL_CONTACT_SOURCE_MAX,
  APPROVAL_WEBSITE_MAX,
  validateApprovalRequest,
  type ApprovalRequestErrors,
  type ApprovalView,
} from "@/lib/sending-approval";

// The request to send to people outside your own team, as the customer meets
// it: a short form ("tell me what you'll use Day3 for"), then a thank-you while
// a person reviews it. Every new workspace goes through this before its first
// real send, whatever plan it is on (lib/sending-approval.ts).
//
// One card for every surface: the dashboard, the day-zero page and /approval,
// where the send-blocked notices and the API error message link to. Written in
// the first person, like the pause texts: a person reads these requests, and
// the copy should sound like it.
//
// Renders nothing for an approved workspace unless `showApproved` is set (the
// /approval page, which would otherwise be empty).
export function SendingApprovalCard({
  approval,
  showApproved = false,
}: {
  approval: ApprovalView;
  showApproved?: boolean;
}) {
  const api = useApi();
  const router = useRouter();
  const [editing, setEditing] = useState(false);
  const [useCase, setUseCase] = useState(approval.useCase ?? "");
  const [contactSource, setContactSource] = useState(approval.contactSource ?? "");
  const [website, setWebsite] = useState(approval.website ?? "");
  const [errors, setErrors] = useState<ApprovalRequestErrors>({});
  const [saving, setSaving] = useState(false);

  if (approval.stage === "approved") {
    if (!showApproved) return null;
    return (
      <Card>
        <CardContent className="space-y-4">
          <div>
            <h2 className="font-medium">You&apos;re approved to send</h2>
            <p className="mt-1 text-sm text-muted-foreground">
              This workspace can email its subscribers. There is nothing more to do here.
            </p>
          </div>
          <Button variant="outline" render={<Link href="/campaigns" />}>
            Go to campaigns
          </Button>
        </CardContent>
      </Card>
    );
  }

  if (approval.stage === "declined") {
    return (
      <Card>
        <CardContent>
          <h2 className="font-medium">I couldn&apos;t approve this workspace for sending</h2>
          <p className="mt-1 text-sm text-muted-foreground">
            I read your request and decided not to open up sending to people outside your team.
            I&apos;m careful here because every customer shares the same sending reputation. If
            I&apos;ve misunderstood what you do, write to me at{" "}
            <a href="mailto:connect@day3.app" className="underline underline-offset-4">
              connect@day3.app
            </a>{" "}
            and tell me more. I read every message.
          </p>
        </CardContent>
      </Card>
    );
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (saving) return;
    const parsed = validateApprovalRequest({ useCase, contactSource, website });
    if (!parsed.ok) {
      setErrors(parsed.errors);
      return;
    }
    setErrors({});
    setSaving(true);
    try {
      await api.post("/api/account/sending-approval", parsed.value);
      setEditing(false);
      toast.success("Thanks, your request is with me");
      // The stage, the send gates and the setup strip are all server-rendered.
      router.refresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Couldn't send your request");
    } finally {
      setSaving(false);
    }
  }

  if (approval.stage === "in_review" && !editing) {
    return (
      <Card>
        <CardContent className="space-y-4">
          <div>
            <h2 className="font-medium">Thanks, your request is with me</h2>
            <p className="mt-1 text-sm text-muted-foreground">
              I review requests personally, usually within a day, and you&apos;ll get an email as
              soon as it&apos;s decided. Until then you can keep setting things up and send test
              emails to your own team.
            </p>
          </div>
          <dl className="space-y-3 rounded-lg border border-border p-3 text-sm">
            <div>
              <dt className="text-xs text-muted-foreground">What you&apos;ll send</dt>
              <dd className="mt-0.5 whitespace-pre-wrap">{approval.useCase}</dd>
            </div>
            <div>
              <dt className="text-xs text-muted-foreground">Where your contacts come from</dt>
              <dd className="mt-0.5 whitespace-pre-wrap">{approval.contactSource}</dd>
            </div>
            {approval.website && (
              <div>
                <dt className="text-xs text-muted-foreground">Website</dt>
                <dd className="mt-0.5 break-all">{approval.website}</dd>
              </div>
            )}
          </dl>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <span className="text-xs text-muted-foreground">
              {approval.requestedAt ? `Sent ${formatDate(approval.requestedAt)}` : ""}
            </span>
            <Button type="button" variant="outline" onClick={() => setEditing(true)}>
              Change my answers
            </Button>
          </div>
        </CardContent>
      </Card>
    );
  }

  return (
    <Card>
      <CardContent className="space-y-4">
        <div>
          <h2 className="font-medium">Tell me what you&apos;ll use Day3 for</h2>
          <p className="mt-1 text-sm text-muted-foreground">
            I look at every new workspace myself before it can email people outside your team. It
            keeps spammers out, and that keeps your emails landing in the inbox. A few sentences is
            plenty. Meanwhile you can keep building and send test emails to your own team.
          </p>
        </div>
        <form onSubmit={submit} noValidate className="space-y-4">
          <div className="space-y-1.5">
            <Label htmlFor="approval-use-case">What will you send?</Label>
            <Textarea
              id="approval-use-case"
              rows={3}
              maxLength={APPROVAL_USE_CASE_MAX}
              placeholder="For example: a monthly product newsletter, and welcome emails for people who sign up for our app."
              value={useCase}
              onChange={(e) => setUseCase(e.target.value)}
              aria-invalid={!!errors.useCase}
              aria-describedby={errors.useCase ? "approval-use-case-error" : undefined}
            />
            {errors.useCase && (
              <p id="approval-use-case-error" className="text-xs text-destructive">
                {errors.useCase}
              </p>
            )}
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="approval-contact-source">Where do your contacts come from?</Label>
            <Textarea
              id="approval-contact-source"
              rows={2}
              maxLength={APPROVAL_CONTACT_SOURCE_MAX}
              placeholder="For example: people who sign up on our website and tick the newsletter box."
              value={contactSource}
              onChange={(e) => setContactSource(e.target.value)}
              aria-invalid={!!errors.contactSource}
              aria-describedby={errors.contactSource ? "approval-contact-source-error" : undefined}
            />
            {errors.contactSource && (
              <p id="approval-contact-source-error" className="text-xs text-destructive">
                {errors.contactSource}
              </p>
            )}
          </div>
          <div className="max-w-lg space-y-1.5">
            <Label htmlFor="approval-website">
              Your website
              <span className="font-normal text-muted-foreground">optional</span>
            </Label>
            <Input
              id="approval-website"
              inputMode="url"
              autoComplete="url"
              maxLength={APPROVAL_WEBSITE_MAX}
              placeholder="acme.com"
              value={website}
              onChange={(e) => setWebsite(e.target.value)}
              aria-invalid={!!errors.website}
              aria-describedby={errors.website ? "approval-website-error" : undefined}
            />
            {errors.website && (
              <p id="approval-website-error" className="text-xs text-destructive">
                {errors.website}
              </p>
            )}
          </div>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <span className="text-xs text-muted-foreground">
              I usually answer within a day.
            </span>
            <div className="flex items-center gap-2">
              {editing && (
                <Button type="button" variant="ghost" disabled={saving} onClick={() => setEditing(false)}>
                  Cancel
                </Button>
              )}
              <Button type="submit" disabled={saving}>
                {saving && <OrbitLoader size={16} />}
                {editing ? "Update request" : "Send request"}
              </Button>
            </div>
          </div>
        </form>
      </CardContent>
    </Card>
  );
}
