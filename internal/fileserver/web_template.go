package fileserver

import (
	"encoding/json"
	"fmt"
	"html"
	"net/http"
	"path"
	"strings"
	"time"

	"github.com/NetWeaverGo/core/internal/logger"
	"github.com/NetWeaverGo/core/internal/models"
)

// fileInfoItem 文件信息项
type fileInfoItem struct {
	Name    string
	Size    int64
	IsDir   bool
	ModTime time.Time
}

// buildBreadcrumb 构建面包屑导航
func (s *WebServer) buildBreadcrumb(urlPath string) string {
	if urlPath == "/" {
		return `<a href="/">根目录</a>`
	}

	// 移除首尾斜杠并分割
	cleanPath := strings.Trim(strings.Trim(urlPath, "/"), "/")
	if cleanPath == "" {
		return `<a href="/">根目录</a>`
	}

	parts := strings.Split(cleanPath, "/")
	var result strings.Builder
	result.WriteString(`<a href="/">根目录</a>`)

	currentPath := "/"
	for _, part := range parts {
		if part == "" {
			continue
		}
		currentPath += part + "/"
		result.WriteString(`<span>/</span>`)
		result.WriteString(`<a href="` + escapeHTML(currentPath) + `">` + escapeHTML(part) + `</a>`)
	}

	return result.String()
}

// renderDirectoryListing 渲染 HTML 格式的目录列表
func (s *WebServer) renderDirectoryListing(w http.ResponseWriter, urlPath string, files []fileInfoItem, config *models.FileServerConfig) {
	// 确保路径以 / 结尾
	if !strings.HasSuffix(urlPath, "/") {
		urlPath += "/"
	}

	// 构建页面标题（对用户可控的 urlPath 进行 HTML 转义）
	title := "目录浏览: " + escapeHTML(urlPath)
	if urlPath == "/" {
		title = "根目录"
	}

	// 权限标识
	canDownload := config.AllowGet
	canUpload := config.AllowPut
	canDelete := config.AllowDel

	// HTML 头部和样式 - 简洁风格
	htmlContent := `<!DOCTYPE html>
<html lang="zh-CN">
<head>
	   <meta charset="UTF-8">
	   <meta name="viewport" content="width=device-width, initial-scale=1.0">
	   <title>` + title + `</title>
	   <style>
` + directoryStyles + `	   </style>
</head>
<body>
	   <div class="container">
	       <div class="header">
	           <h1><span class="icon">📁</span> ` + title + `</h1>
	           <div class="breadcrumb">` + s.buildBreadcrumb(urlPath) + `</div>
	       </div>
	       <div class="upload-section` + map[bool]string{true: "", false: " hidden"}[canUpload] + `">
	           <input type="file" id="fileInput" multiple>
	           <button class="btn btn-primary" onclick="uploadFiles()">上传</button>
	       </div>
	       <table>
	           <thead>
	               <tr>
	                   <th>名称</th>
	                   <th class="size">大小</th>
	                   <th class="modified">修改时间</th>
	                   <th class="actions">操作</th>
	               </tr>
	           </thead>
	           <tbody>
`

	// 添加上级目录链接（非根目录时）
	if urlPath != "/" {
		// 使用 path 包处理 URL 路径，确保使用正斜杠
		parentPath := path.Dir(strings.TrimSuffix(urlPath, "/"))
		if parentPath == "." {
			parentPath = "/"
		}
		if !strings.HasSuffix(parentPath, "/") {
			parentPath += "/"
		}
		htmlContent += `                <tr>
	                   <td><a href="` + html.EscapeString(parentPath) + `" class="file-link"><span class="icon">📁</span> ..</a></td>
	                   <td class="size">-</td>
	                   <td class="modified">-</td>
	                   <td class="actions">-</td>
	               </tr>
`
	}

	// 格式化文件大小
	formatSize := func(size int64) string {
		if size < 1024 {
			return fmt.Sprintf("%d B", size)
		} else if size < 1024*1024 {
			return fmt.Sprintf("%.1f KB", float64(size)/1024)
		} else if size < 1024*1024*1024 {
			return fmt.Sprintf("%.1f MB", float64(size)/(1024*1024))
		}
		return fmt.Sprintf("%.1f GB", float64(size)/(1024*1024*1024))
	}

	// 格式化时间
	formatTime := func(t time.Time) string {
		return t.Format("2006-01-02 15:04")
	}

	// 先添加目录，再添加文件（对文件名和路径进行 HTML 转义，使用 data-* 属性防止 XSS）
	for _, f := range files {
		if f.IsDir {
			safeName := escapeHTML(f.Name)
			dirPath := urlPath + f.Name + "/"
			safeDirPath := escapeHTML(dirPath)
			deleteBtn := ""
			if canDelete {
				deleteBtn = `<button type="button" class="btn btn-delete" data-path="` + safeDirPath + `" data-isdir="true" title="删除">删除</button>`
			}
			htmlContent += `                <tr>
	                   <td><a href="` + safeDirPath + `" class="file-link"><span class="icon">📁</span> ` + safeName + `/</a></td>
	                   <td class="size">-</td>
	                   <td class="modified">` + formatTime(f.ModTime) + `</td>
	                   <td class="actions">` + deleteBtn + `</td>
	               </tr>
`
		}
	}

	for _, f := range files {
		if !f.IsDir {
			safeName := escapeHTML(f.Name)
			filePath := urlPath + f.Name
			safeFilePath := escapeHTML(filePath)
			// 构建操作按钮
			var actionBtns string
			if canDownload {
				actionBtns += `<a href="` + safeFilePath + `" download class="btn btn-download" title="下载">下载</a>`
			}
			if canDelete {
				actionBtns += ` <button type="button" class="btn btn-delete" data-path="` + safeFilePath + `" data-isdir="false" title="删除">删除</button>`
			}
			if actionBtns == "" {
				actionBtns = "-"
			}
			htmlContent += `                <tr>
	                   <td><a href="` + safeFilePath + `" class="file-link"><span class="icon">📄</span> ` + safeName + `</a></td>
	                   <td class="size">` + formatSize(f.Size) + `</td>
	                   <td class="modified">` + formatTime(f.ModTime) + `</td>
	                   <td class="actions">` + actionBtns + `</td>
	               </tr>
`
		}
	}

	// 如果目录为空（除了可能有的上级目录）
	if len(files) == 0 && urlPath == "/" {
		htmlContent += `                <tr><td colspan="4" class="empty">目录为空</td></tr>
`
	}

	currentPathJSON, err := json.Marshal(urlPath)
	if err != nil {
		currentPathJSON = []byte(`"/"`)
	}

	htmlContent += `            </tbody>
	       </table>
	       <div class="footer">
	           NetWeaverGo HTTP File Server
	       </div>
	   </div>
	   <div class="drop-zone" id="dropZone">拖放文件到此处上传</div>
	   <script>
	       // 当前目录路径（经 JSON 编码注入，自动转义特殊字符与闭合标签）
	       const currentPath = ` + string(currentPathJSON) + `;
	       const canUpload = ` + fmt.Sprintf("%v", canUpload) + `;
	       const canDelete = ` + fmt.Sprintf("%v", canDelete) + `;

	       // 事件委托处理删除按钮，避免内联 JS 字符串拼接
	       document.addEventListener('click', (e) => {
	           const btn = e.target.closest('.btn-delete[data-path]');
	           if (!btn) return;
	           const itemPath = btn.getAttribute('data-path');
	           const isDir = btn.getAttribute('data-isdir') === 'true';
	           if (itemPath) {
	               deleteItem(itemPath, isDir);
	           }
	       });

	       // 显示提示消息
	       function showToast(message, type) {
	           const toast = document.createElement('div');
	           toast.className = 'toast ' + type;
	           toast.textContent = message;
	           document.body.appendChild(toast);
	           setTimeout(() => toast.remove(), 3000);
	       }

	       // 上传文件
	       async function uploadFiles() {
	           const input = document.getElementById('fileInput');
	           if (!input.files || input.files.length === 0) {
	               showToast('请先选择文件', 'error');
	               return;
	           }

	           const uploadBtn = document.querySelector('.upload-section .btn-primary');
	           uploadBtn.disabled = true;
	           uploadBtn.textContent = '上传中...';

	           let successCount = 0;
	           let failCount = 0;

	           for (const file of input.files) {
	               const filePath = currentPath + file.name;
	               try {
	                   const response = await fetch(filePath, {
	                       method: 'PUT',
	                       body: file
	                   });
	                   if (response.ok) {
	                       successCount++;
	                   } else {
	                       failCount++;
	                   }
	               } catch (err) {
	                   failCount++;
	                   console.error('Upload error:', err);
	               }
	           }

	           uploadBtn.disabled = false;
	           uploadBtn.textContent = '上传';
	           input.value = '';

	           if (successCount > 0) {
	               showToast('成功上传 ' + successCount + ' 个文件', 'success');
	               setTimeout(() => location.reload(), 1000);
	           }
	           if (failCount > 0) {
	               showToast('上传失败 ' + failCount + ' 个文件', 'error');
	           }
	       }

	       // 删除文件或目录
	       async function deleteItem(itemPath, isDir) {
	           const itemType = isDir ? '目录' : '文件';
	           const itemName = itemPath.split('/').filter(s => s).pop() || itemPath;
	           
	           if (!confirm('确定要删除' + itemType + ' "' + itemName + '" 吗？\\n此操作不可撤销！')) {
	               return;
	           }

	           try {
	               const response = await fetch(itemPath, {
	                   method: 'DELETE'
	               });
	               
	               if (response.ok) {
	                   showToast(itemType + '删除成功', 'success');
	                   setTimeout(() => location.reload(), 1000);
	               } else if (response.status === 403) {
	                   showToast('没有删除权限', 'error');
	               } else {
	                   showToast('删除失败: ' + response.statusText, 'error');
	               }
	           } catch (err) {
	               showToast('删除失败: ' + err.message, 'error');
	               console.error('Delete error:', err);
	           }
	       }

	       // 支持拖拽上传
	       if (canUpload) {
	           const dropZone = document.getElementById('dropZone');
	           
	           document.addEventListener('dragover', (e) => {
	               e.preventDefault();
	               dropZone.classList.add('active');
	           });
	           
	           document.addEventListener('dragleave', (e) => {
	               e.preventDefault();
	               if (e.target === document || e.target === document.body) {
	                   dropZone.classList.remove('active');
	               }
	           });
	           
	           document.addEventListener('drop', async (e) => {
	               e.preventDefault();
	               dropZone.classList.remove('active');
	               
	               const files = e.dataTransfer.files;
	               if (files.length === 0) return;

	               const uploadBtn = document.querySelector('.upload-section .btn-primary');
	               uploadBtn.disabled = true;
                uploadBtn.textContent = '⏳ 上传中...';

                let successCount = 0;
                let failCount = 0;

                for (const file of files) {
                    const filePath = currentPath + file.name;
                    try {
                        const response = await fetch(filePath, {
                            method: 'PUT',
                            body: file
                        });
                        if (response.ok) {
                            successCount++;
                        } else {
                            failCount++;
                        }
                    } catch (err) {
                        failCount++;
                        console.error('Upload error:', err);
                    }
                }

                uploadBtn.disabled = false;
                uploadBtn.textContent = '上传';

                if (successCount > 0) {
                    showToast('成功上传 ' + successCount + ' 个文件', 'success');
                    setTimeout(() => location.reload(), 1000);
                }
                if (failCount > 0) {
                    showToast('上传失败 ' + failCount + ' 个文件', 'error');
                }
            });
        }
    </script>
</body>
</html>`

	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.WriteHeader(http.StatusOK)
	if _, err := w.Write([]byte(htmlContent)); err != nil {
		logger.Debug("FileServer:HTTP", "-", "写入目录列表 HTML 响应失败: urlPath=%s err=%v", urlPath, err)
	}
}

// escapeHTML 转义 HTML 特殊字符，防止 XSS 攻击
func escapeHTML(s string) string {
	return html.EscapeString(s)
}
