type Backup = {
  filename: string;
  file_path: string;
  file_size: number;
  timestamp: string;
  reason: string;
};

export type BackupListType = Backup[];
