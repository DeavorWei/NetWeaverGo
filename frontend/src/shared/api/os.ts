import { OSBridge } from '@/bindings/github.com/NetWeaverGo/core/internal/desktop'
import { invoke, type InvokeOptions } from './invoke'

export function openFileLocation(path: string, options?: InvokeOptions): Promise<void> {
  return invoke(() => OSBridge.OpenFileLocation(path), {
    operation: 'OSBridge.OpenFileLocation',
    ...options,
  })
}

export function openFileWithDefaultApp(path: string, options?: InvokeOptions): Promise<void> {
  return invoke(() => OSBridge.OpenFileWithDefaultApp(path), {
    operation: 'OSBridge.OpenFileWithDefaultApp',
    ...options,
  })
}

export function selectFile(
  title: string,
  filterName: string,
  pattern: string,
  options?: InvokeOptions,
): Promise<string> {
  return invoke(() => OSBridge.SelectFile(title, filterName, pattern), {
    operation: 'OSBridge.SelectFile',
    ...options,
  })
}

export function selectDirectory(title: string, options?: InvokeOptions): Promise<string> {
  return invoke(() => OSBridge.SelectDirectory(title), {
    operation: 'OSBridge.SelectDirectory',
    ...options,
  })
}

export function saveFile(
  title: string,
  defaultFilename: string,
  options?: InvokeOptions,
): Promise<string> {
  return invoke(() => OSBridge.SaveFile(title, defaultFilename), {
    operation: 'OSBridge.SaveFile',
    ...options,
  })
}

export function openExternalURL(url: string, options?: InvokeOptions): Promise<void> {
  return invoke(() => OSBridge.OpenURL(url), {
    operation: 'OSBridge.OpenURL',
    ...options,
  })
}
