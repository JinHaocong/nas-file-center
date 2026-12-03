export interface DirectoryPickerProps {
  value?: string | string[];
  /** Alternate label for a selected read-only single path, without changing its selection. */
  displayPath?: string;
  onChange?: (value: any) => void;
  multiple?: boolean;
  disabled?: boolean;
  placeholder?: string;
  allowManualInput?: boolean;
}

export interface DirectoryPickerModalProps {
  open: boolean;
  disabled?: boolean;
  onCancel: () => void;
  onConfirm: (selected: string | string[]) => void;
  multiple?: boolean;
  initialPath?: string;
  selectedValues?: string | string[];
  returnFocusTo?: HTMLElement | null;
  inline?: {
    rootPath: string;
    onBusyChange?: (busy: boolean) => void;
  };
}
