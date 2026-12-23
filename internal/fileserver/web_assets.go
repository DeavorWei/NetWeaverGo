package fileserver

// directoryStyles preserves the directory listing page styles verbatim.
const directoryStyles = `	       * {
	           margin: 0;
	           padding: 0;
	           box-sizing: border-box;
	       }
	       body {
	           font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
	           background: #f5f5f5;
	           min-height: 100vh;
	           padding: 0;
	           color: #333;
	       }
	       .container {
	           max-width: 960px;
	           margin: 0 auto;
	           background: #fff;
	           min-height: 100vh;
	       }
	       .header {
	           padding: 16px 24px;
	           border-bottom: 1px solid #e0e0e0;
	           background: #fafafa;
	       }
	       .header h1 {
	           font-size: 1.1em;
	           font-weight: 500;
	           color: #333;
	           display: flex;
	           align-items: center;
	           gap: 8px;
	       }
	       .breadcrumb {
	           margin-top: 8px;
	           font-size: 0.85em;
	           color: #666;
	       }
	       .breadcrumb a {
	           color: #0066cc;
	           text-decoration: none;
	       }
	       .breadcrumb a:hover {
	           text-decoration: underline;
	       }
	       .breadcrumb span {
	           color: #999;
	           margin: 0 4px;
	       }
	       .upload-section {
	           padding: 12px 24px;
	           border-bottom: 1px solid #e0e0e0;
	           display: flex;
	           align-items: center;
	           gap: 12px;
	           background: #fafafa;
	       }
	       .upload-section.hidden {
	           display: none;
	       }
	       .upload-section input[type="file"] {
	           font-size: 0.85em;
	           color: #555;
	       }
	       .btn {
	           padding: 6px 12px;
	           border: 1px solid #ddd;
	           border-radius: 4px;
	           cursor: pointer;
	           font-size: 0.85em;
	           font-weight: 400;
	           background: #fff;
	           color: #333;
	           transition: background 0.15s, border-color 0.15s;
	           display: inline-flex;
	           align-items: center;
	           gap: 4px;
	       }
	       .btn:disabled {
	           opacity: 0.5;
	           cursor: not-allowed;
	       }
	       .btn:hover:not(:disabled) {
	           background: #f5f5f5;
	           border-color: #ccc;
	       }
	       .btn-primary {
	           background: #0066cc;
	           color: #fff;
	           border-color: #0066cc;
	       }
	       .btn-primary:hover:not(:disabled) {
	           background: #0055aa;
	           border-color: #0055aa;
	       }
	       .btn-download {
	           background: transparent;
	           color: #0066cc;
	           border-color: transparent;
	           padding: 4px 8px;
	           font-size: 0.8em;
	       }
	       .btn-download:hover {
	           background: #e8f4fc;
	           border-color: transparent;
	           text-decoration: none;
	       }
	       .btn-delete {
	           background: transparent;
	           color: #cc3333;
	           border-color: transparent;
	           padding: 4px 8px;
	           font-size: 0.8em;
	       }
	       .btn-delete:hover:not(:disabled) {
	           background: #fce8e8;
	           border-color: transparent;
	       }
	       table {
	           width: 100%;
	           border-collapse: collapse;
	       }
	       th {
	           padding: 10px 16px;
	           text-align: left;
	           font-weight: 500;
	           color: #666;
	           font-size: 0.8em;
	           text-transform: uppercase;
	           letter-spacing: 0.5px;
	           border-bottom: 1px solid #e0e0e0;
	           background: #fafafa;
	       }
	       th.size {
	           width: 100px;
	           text-align: right;
	       }
	       th.modified {
	           width: 160px;
	       }
	       th.actions {
	           width: 120px;
	           text-align: center;
	       }
	       td {
	           padding: 8px 16px;
	           border-bottom: 1px solid #f0f0f0;
	           font-size: 0.9em;
	       }
	       td.actions {
	           text-align: center;
	           white-space: nowrap;
	       }
	       tr:hover {
	           background: #f9f9f9;
	       }
	       a.file-link {
	           color: #0066cc;
	           text-decoration: none;
	           display: flex;
	           align-items: center;
	           gap: 6px;
	       }
	       a.file-link:hover {
	           text-decoration: underline;
	       }
	       .icon {
	           font-size: 1em;
	           opacity: 0.7;
	       }
	       .size {
	           text-align: right;
	           color: #888;
	           font-family: "SF Mono", Monaco, "Courier New", monospace;
	           font-size: 0.85em;
	       }
	       .modified {
	           color: #888;
	           font-size: 0.85em;
	       }
	       .empty {
	           text-align: center;
	           padding: 48px 24px;
	           color: #999;
	           font-size: 0.9em;
	       }
	       .footer {
	           text-align: center;
	           padding: 16px;
	           color: #999;
	           font-size: 0.8em;
	           border-top: 1px solid #e0e0e0;
	           background: #fafafa;
	       }
	       .toast {
	           position: fixed;
	           bottom: 24px;
	           right: 24px;
	           padding: 10px 16px;
	           border-radius: 4px;
	           color: #fff;
	           font-size: 0.85em;
	           font-weight: 400;
	           z-index: 1000;
	           box-shadow: 0 2px 8px rgba(0,0,0,0.15);
	           animation: fadeIn 0.2s ease;
	       }
	       .toast.success {
	           background: #2d8a2d;
	       }
	       .toast.error {
	           background: #cc3333;
	       }
	       @keyframes fadeIn {
	           from { opacity: 0; transform: translateY(10px); }
	           to { opacity: 1; transform: translateY(0); }
	       }
	       .loading {
	           opacity: 0.6;
	           pointer-events: none;
	       }
	       .drop-zone {
	           position: fixed;
	           top: 0;
	           left: 0;
	           right: 0;
	           bottom: 0;
	           background: rgba(0, 102, 204, 0.1);
	           border: 2px dashed #0066cc;
	           display: none;
	           align-items: center;
	           justify-content: center;
	           z-index: 100;
	           font-size: 1.2em;
	           color: #0066cc;
	       }
	       .drop-zone.active {
	           display: flex;
	       }
`
