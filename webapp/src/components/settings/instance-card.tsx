"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import { Check, Loader2, Server } from "lucide-react";
import { toast } from "sonner";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import {
  DataLocationNote,
  PushContactField,
  ServerAddressesField,
  SiteAddressField,
} from "@/components/setup/instance-fields";
import { useInstanceSetup, useSaveInstanceSetup, type InstanceSetupValues } from "@/hooks/use-instance-setup";
import { normaliseSiteUrl, normaliseVapidSubject } from "@/lib/first-run";
import { normaliseServerAddresses } from "@/lib/server-addresses";

/**
 * Settings → This install (a category of its own on the index): the first-run sequence's install steps found
 * again (RFC-024 §8, "every step can be found again in Settings"). Shown
 * only to the install's operator; for every other family it renders nothing.
 */
export function InstanceCard() {
  const t = useTranslations("settings.instance");
  const { data: instance } = useInstanceSetup();
  const save = useSaveInstanceSetup();
  const [address, setAddress] = useState<string | null>(null);
  const [contact, setContact] = useState<string | null>(null);
  const [addressInvalid, setAddressInvalid] = useState(false);
  const [contactInvalid, setContactInvalid] = useState(false);
  const [others, setOthers] = useState<string | null>(null);
  const [othersInvalid, setOthersInvalid] = useState(false);

  if (!instance?.operator) return null;

  const storedAddress = instance.siteUrl?.source === "install" ? (instance.siteUrl.value ?? "") : "";
  const storedContact = instance.pushContact?.source === "install" ? (instance.pushContact.value ?? "") : "";
  const addressValue = address ?? storedAddress;
  const contactValue = contact ?? storedContact;
  const storedOthers = instance.serverAddresses?.source === "install" ? (instance.serverAddresses.value ?? "") : "";
  const othersValue = others ?? storedOthers;
  const dirty =
    (address !== null && address !== storedAddress) ||
    (contact !== null && contact !== storedContact) ||
    (others !== null && others !== storedOthers);

  const onSave = () => {
    const values: InstanceSetupValues = {};
    if (address !== null && address !== storedAddress) {
      if (address.trim() === "") values.site_url = null;
      else {
        const v = normaliseSiteUrl(address);
        if (!v) return setAddressInvalid(true);
        values.site_url = v;
      }
    }
    if (contact !== null && contact !== storedContact) {
      if (contact.trim() === "") values.vapid_subject = null;
      else {
        const v = normaliseVapidSubject(contact);
        if (!v) return setContactInvalid(true);
        values.vapid_subject = v;
      }
    }
    if (others !== null && others !== storedOthers) {
      if (others.trim() === "") values.server_addresses = null;
      else {
        const v = normaliseServerAddresses(others);
        if (!v) return setOthersInvalid(true);
        values.server_addresses = v;
      }
    }
    save.mutate(values, {
      onSuccess: () => {
        setAddress(null);
        setContact(null);
        setOthers(null);
        toast.success(t("saved"));
      },
      onError: (err) => {
        if (err instanceof Error && err.message === "pin_required") return;
        toast.error(t("saveFailed"));
      },
    });
  };

  return (
    // No data-setting: the settings search lists the same entries for every
    // family, and this card exists only for the install's operator.
    // Its heading is the "This install" category row it sits in.
    <div id="instance" data-testid="instance-card">
      <Card className="p-4 space-y-6">
        <div className="flex items-start gap-3">
          <div className="p-2 rounded-lg bg-primary/10 shrink-0">
            <Server className="size-5 text-primary" strokeWidth={1.75} />
          </div>
          <p className="text-sm text-muted-foreground">{t("description")}</p>
        </div>
        <SiteAddressField
          value={addressValue}
          onChange={(v) => {
            setAddress(v);
            setAddressInvalid(false);
          }}
          source={instance.siteUrl?.source}
          inForce={instance.siteUrl?.value}
          invalid={addressInvalid}
          disabled={save.isPending}
        />
        <PushContactField
          value={contactValue}
          onChange={(v) => {
            setContact(v);
            setContactInvalid(false);
          }}
          source={instance.pushContact?.source}
          inForce={instance.pushContact?.value}
          invalid={contactInvalid}
          disabled={save.isPending}
        />
        <ServerAddressesField
          value={othersValue}
          onChange={(v) => {
            setOthers(v);
            setOthersInvalid(false);
          }}
          source={instance.serverAddresses?.source}
          inForce={instance.serverAddresses?.value}
          invalid={othersInvalid}
          disabled={save.isPending}
        />
        <DataLocationNote aio={instance.aio} />
        <Button size="sm" onClick={onSave} disabled={!dirty || save.isPending} data-testid="instance-save">
          {save.isPending ? <Loader2 className="size-4 mr-1 animate-spin" /> : <Check className="size-4 mr-1" />}
          {t("save")}
        </Button>
      </Card>
    </div>
  );
}
