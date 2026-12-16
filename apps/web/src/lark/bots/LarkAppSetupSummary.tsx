import { larkAppFeatureStatusLabels, larkAppOptionalFeatures, type LarkAppSetupStatus } from '@dutydeck/shared';
import { Banner } from '../../ui/primitives';
import { slashCommandNotice } from './wizard-draft';

export function LarkAppSetupSummary({ setup, fromCreation }: { setup: LarkAppSetupStatus; fromCreation: boolean }) {
  const slash = setup.slashCommands;
  const menu = slash === 'configured' ? '原生斜杠命令菜单已同步'
    : slash === 'unverified' ? '原生斜杠命令菜单未核实'
    : slash === 'pending_review' ? '原生斜杠命令菜单尚未同步，等待审核'
    : slashCommandNotice(slash);
  return <Banner tone={setup.publication === 'pending_review' || Object.values(setup.features).includes('unavailable') ? 'warning' : 'info'}>
    <div className="font-medium">{fromCreation ? '创建结果' : '自动配置结果'}</div>
    {setup.publication === 'published' && <p>应用已发布</p>}
    {setup.publication === 'unverified' && <p>发布状态未核实</p>}
    <p>接收消息待验证</p>
    <ul className="mt-1 space-y-0.5">
      {Object.entries(larkAppOptionalFeatures).map(([key, feature]) => <li key={key}>
        {feature.label} {larkAppFeatureStatusLabels[setup.features[key as keyof typeof larkAppOptionalFeatures]]}
      </li>)}
      <li>{menu}</li>
    </ul>
  </Banner>;
}
