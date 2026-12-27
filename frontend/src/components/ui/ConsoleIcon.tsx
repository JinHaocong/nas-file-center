import React from 'react';
import {
  Activity, Archive, ArrowDown, ArrowLeft, ArrowRight, ArrowUp, Bell, CalendarDays, Check,
  CircleCheck, Cloud, Copy, ChevronDown, ChevronLeft, ChevronRight, ChevronUp, Clock3, Database, Ellipsis,
  FileCheck2, FileSearch, FileText, Folder, FolderOpen, Folders,
  GitCompareArrows, HardDrive, History, Image, ImageOff, Info, Layers3, LayoutDashboard, Link2, ListChecks,
  LockKeyhole, LogOut, Menu, Moon, PanelLeftClose, PanelLeftOpen, PanelRight, Pencil, Play, Plus, RefreshCw,
  ScanSearch, Search, Settings, ShieldCheck, SlidersHorizontal, Star, Sun, Trash2,
  Terminal, UserRound, Wifi, WifiOff, Workflow, X, Zap,
} from 'lucide-react';
import type { LucideIcon, LucideProps } from 'lucide-react';

/** Named icon vocabulary stays stable as product routes migrate. */
const icons = {
  activity: Activity,
  archive: Archive,
  'arrow-up': ArrowUp,
  'arrow-down': ArrowDown,
  'arrow-left': ArrowLeft,
  'arrow-right': ArrowRight,
  bell: Bell,
  calendar: CalendarDays,
  check: Check,
  'check-circle': CircleCheck,
  copy: Copy,
  'chevron-up': ChevronUp,
  'chevron-down': ChevronDown,
  'chevron-left': ChevronLeft,
  'chevron-right': ChevronRight,
  clock: Clock3,
  cloud: Cloud,
  database: Database,
  ellipsis: Ellipsis,
  'file-check': FileCheck2,
  'file-search': FileSearch,
  'file-text': FileText,
  folder: Folder,
  'folder-open': FolderOpen,
  folders: Folders,
  'git-compare': GitCompareArrows,
  'hard-drive': HardDrive,
  history: History,
  image: Image,
  'image-off': ImageOff,
  info: Info,
  layers: Layers3,
  link: Link2,
  'layout-dashboard': LayoutDashboard,
  'list-checks': ListChecks,
  lock: LockKeyhole,
  'log-out': LogOut,
  menu: Menu,
  moon: Moon,
  'panel-left-close': PanelLeftClose,
  'panel-left-open': PanelLeftOpen,
  'panel-right': PanelRight,
  pencil: Pencil,
  play: Play,
  plus: Plus,
  refresh: RefreshCw,
  'scan-search': ScanSearch,
  search: Search,
  settings: Settings,
  'shield-check': ShieldCheck,
  sliders: SlidersHorizontal,
  star: Star,
  sun: Sun,
  trash: Trash2,
  terminal: Terminal,
  user: UserRound,
  wifi: Wifi,
  'wifi-off': WifiOff,
  workflow: Workflow,
  x: X,
  zap: Zap,
} satisfies Record<string, LucideIcon>;

export type ConsoleIconName = keyof typeof icons;

interface Props extends Omit<LucideProps, 'size'> {
  name: ConsoleIconName;
  size?: number;
}

export const ConsoleIcon: React.FC<Props> = ({
  name, size = 20, 'aria-hidden': ariaHidden = true, ...props
}) => {
  const Icon = icons[name];
  return <Icon size={size} strokeWidth={1.85} aria-hidden={ariaHidden} {...props} />;
};
