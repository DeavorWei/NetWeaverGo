import { OSBridge } from '@/bindings/github.com/NetWeaverGo/core/internal/desktop'
import { invoke } from './invoke'

export function openFileLocation(path: string): Promise<void> {
  return invoke(() => OSBridge.OpenFileLocation(path))
}

export function openFileWithDefaultApp(path: string): Promise<void> {
  return invoke(() => OSBridge.OpenFileWithDefaultApp(path))
}

export function selectFile(title: string, filterName: string, pattern: string): Promise<string> {
  return invoke(() => OSBridge.SelectFile(title, filterName, pattern))
}

export function selectDirectory(title: string): Promise<string> {
  return invoke(() => OSBridge.SelectDirectory(title))
}

export function saveFile(title: string, defaultFilename: string): Promise<string> {
  return invoke(() => OSBridge.SaveFile(title, defaultFilename))
}

export function openExternalURL(url: string): Promise<void> {
  return invoke(() => OSBridge.OpenURL(url))
}
