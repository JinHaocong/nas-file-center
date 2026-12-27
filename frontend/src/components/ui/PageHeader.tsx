import React from 'react';
import { PaperScene } from '../paper/PaperScene';

interface PageHeaderProps {
  title: string;
  description?: React.ReactNode;
  actions?: React.ReactNode;
  className?: string;
}

export const PageHeader: React.FC<PageHeaderProps> = ({
  title,
  description,
  actions,
  className = '',
}) => (
  <header className={`nfc-page-header ${className}`.trim()}>
    <div className="nfc-page-header-copy" data-long-title={title.length >= 6 || undefined}>
      <PaperScene />
      <h1 className="nfc-page-title">{title}</h1>
      {description && <div className="nfc-page-description">{description}</div>}
    </div>
    {actions && <div className="nfc-page-actions">{actions}</div>}
  </header>
);
