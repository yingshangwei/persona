import { useEffect, useState, useSyncExternalStore } from "react";
import { credentialOwner, subscribeCredentialOwner } from "./api";
import type { Count } from "./workbench-badge-channel";

export function useWorkbenchBadge(manager?: string) {
  const owner = useSyncExternalStore(subscribeCredentialOwner, credentialOwner, credentialOwner);
  const [count,setCount] = useState<Count>();
  useEffect(() => {
    setCount(undefined);
    if (!manager) return;
    let live = true;
    let stop: (() => void) | undefined;
    void import("./workbench-badge-channel").then(({watch}) => {
      if (live && owner === credentialOwner()) stop = watch(manager, owner, setCount);
    }).catch(() => { /* The sidebar remains usable without a badge. */ });
    return () => { live = false; stop?.(); };
  }, [manager,owner]);
  return count && manager === count.manager && owner === count.owner ? count.value : undefined;
}
