import React, { useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { useTitle } from '../../hooks/useTitle';
import { fileWorkspaceReturn } from '../../components/layout/navItems';
import { ConsoleEmpty } from '../../components/ui/ConsoleEmpty';
import { ConsoleIcon, type ConsoleIconName } from '../../components/ui/ConsoleIcon';
import { workspaceRenameSelection } from '../../utils/advancedRenameSafety';
import { ImmediateDirectoryRename } from './ImmediateDirectoryRename';
import { ImmediateFileRename } from './ImmediateFileRename';
import { AdvancedRenameEditor } from './AdvancedRenameEditor';

type RenameScope = 'directories' | 'files' | 'advanced';
const modes: readonly { value: RenameScope; label: string; icon: ConsoleIconName }[] = [
  { value: 'directories', label: '目录改名', icon: 'folder' },
  { value: 'files', label: '文件改名', icon: 'file-text' },
  { value: 'advanced', label: '高级规则', icon: 'sliders' },
];

/** Only the active mode is mounted; switching mode invalidates its local Preview. */
export const RenamePage: React.FC = () => {
  useTitle('批量重命名');
  const location = useLocation();
  const [scope, setScope] = useState<RenameScope>('directories');
  const fromSelection = new URLSearchParams(location.search).get('mode') === 'selected';
  const pageClass = 'nfc-operations-page nfc-rename-page nfc-page-layout-workbench nfc-v2-rename-page nfc-tool-workspace';
  if (fromSelection) {
    const selection = workspaceRenameSelection(location.state);
    const returnTo = fileWorkspaceReturn(location.state) ?? '/dashboard';
    return <div className={pageClass}>
      {selection
        ? <AdvancedRenameEditor key={location.key} selection={selection} returnTo={returnTo} />
        : <ConsoleEmpty title="请先在文件空间选择文件"
            action={<Link to={returnTo} state={{ restoreFileWorkspace: true }}>返回文件空间</Link>} />}
    </div>;
  }
  return (
    <div className={pageClass}>
      <div className="nfc-v2-rename-mode" role="radiogroup" aria-label="重命名模式">
        {modes.map(mode => (
          <label key={mode.value} className={scope === mode.value ? 'is-selected' : ''}>
            <input type="radio" name="rename-mode" checked={scope === mode.value}
              value={mode.value} onChange={() => setScope(mode.value)} />
            <ConsoleIcon name={mode.icon} size={17} />
            <span>{mode.label}</span>
          </label>
        ))}
      </div>
      {scope === 'directories' ? <ImmediateDirectoryRename />
        : scope === 'files' ? <ImmediateFileRename />
        : <AdvancedRenameEditor />}
    </div>
  );
};
