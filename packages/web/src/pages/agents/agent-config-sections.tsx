import { IdentitySection, LimitsSection, PermissionsSection } from './config-basic-sections.js';
import { BehaviorSection } from './config-behavior-section.js';
import { CapabilitySection } from './config-capability-section.js';
import type { ConfigSectionProps } from './config-section-shared.js';

export function AgentConfigSection(p: ConfigSectionProps) {
  if (p.section === 'identity') {
    return <IdentitySection full={p.full} control={p.control} disabled={p.configDisabled} />;
  }
  if (p.section === 'behavior') {
    return (
      <BehaviorSection
        control={p.control}
        isSubAgent={p.isSubAgent}
        disabled={p.configDisabled}
        canManageBindings={p.canManageBindings}
      />
    );
  }
  if (p.section === 'capability') {
    return (
      <CapabilitySection
        full={p.full}
        isSubAgent={p.isSubAgent}
        control={p.control}
        set={p.set}
        bindingsDisabled={p.bindingsDisabled}
        canManageBindings={p.canManageBindings}
      />
    );
  }
  if (p.section === 'permissions') {
    return (
      <PermissionsSection
        control={p.control}
        getValues={p.getValues}
        set={p.set}
        isSubAgent={p.isSubAgent}
        disabled={p.configDisabled}
      />
    );
  }
  return (
    <LimitsSection
      control={p.control}
      set={p.set}
      isSubAgent={p.isSubAgent}
      disabled={p.configDisabled}
      canManageBindings={p.canManageBindings}
    />
  );
}
