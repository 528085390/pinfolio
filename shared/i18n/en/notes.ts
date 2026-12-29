// 便签页（列表、卡片、输入框、筛选行、图片上传）。
import type { Dict } from '../core'

export const notes: Dict = {
  // 空态
  '没有匹配的归档便签': 'No archived notes match',
  '还没有归档的便签': 'No archived notes yet',
  '没有匹配的便签': 'No notes match',
  '还没有便签': 'No notes yet',
  '换个关键词试试。': 'Try a different keyword.',
  '点便签右上角的「归档」把用不着的收起来；归档后默认不显示，只在这里看得到。':
    'Use “Archive” in a note’s top-right corner to put it away; archived notes are hidden by default and only show up here.',
  '换个关键词，或清掉筛选条件。': 'Try another keyword, or clear the filters.',
  '在上面写第一条。用 #标签 归类，点 📌 置顶，点左边的圆圈标记完成。':
    'Write your first note above. Use #tags to group them, 📌 to pin, and the circle on the left to mark it done.',
  '写第一条便签': 'Write your first note',
  '返回便签': 'Back to notes',

  // 列表分区 / 筛选行
  '已归档 · 只读': 'Archived · read-only',
  '置顶': 'Pinned',
  '未完成': 'Open',
  '已完成': 'Done',
  '已归档': 'Archived',
  '新标签': 'New tag',
  '新建一个标签': 'Create a tag',
  '搜索便签': 'Search notes',
  '归档的便签默认不显示；在这里查看、恢复或永久删除':
    'Archived notes are hidden by default; view, restore or delete them here',

  // 卡片
  '已归档（只读）': 'Archived (read-only)',
  '双击取消完成': 'Double-click to mark as not done',
  '双击标记完成': 'Double-click to mark as done',
  '标记为未完成': 'Mark as not done',
  '标记为已完成': 'Mark as done',
  '· 已编辑': '· edited',
  '恢复': 'Restore',
  '永久删除': 'Delete permanently',
  '取消置顶': 'Unpin',
  '归档': 'Archive',
  '打开关联资产': 'Open linked asset',

  // 输入框
  '记点什么…  用 #标签 自动归类，Ctrl/⌘ + Enter 保存；图片和文件都可以直接粘贴或拖进来':
    'Jot something down…  use #tags to file it, Ctrl/⌘ + Enter to save; images and files can be pasted or dropped in',
  '松手就上传图片': 'Drop to upload the image',
  '松手就上传附件': 'Drop to upload the attachment',
  '置顶这条便签': 'Pin this note',
  '从已有标签里挑一个插进便签': 'Pick an existing tag to insert into the note',
  '标签': 'Tag',
  '点一下插进便签': 'Click to insert into the note',
  '还没有标签': 'No tags yet',
  '新建标签…': 'New tag…',
  '插入图片（也可以直接粘贴或拖进来）': 'Insert an image (you can also paste or drag one in)',
  '插入文件（也可以直接粘贴或拖进来）': 'Insert a file (you can also paste or drag one in)',
  '上传中…': 'Uploading…',
  '图片': 'Image',
  'Ctrl/⌘ + Enter 保存': 'Ctrl/⌘ + Enter to save',
  '记下': 'Add note',
  '也可以直接手打': 'You can also type',

  // 新建标签弹层
  '新建标签': 'New tag',
  '创建': 'Create',
  '例如：待办': 'e.g. To do',
  '创建后会直接插到便签里；也可以只在设置页管理。':
    'It is inserted into the note right away; you can also manage tags only on the settings page.',

  // 确认与图片上传报错
  '永久删除这条便签？不可恢复。': 'Delete this note permanently? This cannot be undone.',
  '只能插入 PNG / JPEG / WebP / GIF 图片': 'Only PNG / JPEG / WebP / GIF images can be inserted',
  '图片上传失败：{msg}': 'Image upload failed: {msg}',
  '附件上传失败：{msg}': 'Upload failed: {msg}',
  '附件上传失败': 'Upload failed',
  '空文件传不了': 'Empty files cannot be uploaded',
  '「{name}」超过 1 GB，传不了': '“{name}” is over the 1 GB limit and cannot be uploaded',
  '图片上传失败': 'Image upload failed',

  // 上传队列（UploadTray）：每条附件的状态、进度与操作
  '上传列表': 'Uploads',
  '排队中': 'Queued',
  '已上传': 'Uploaded',
  '取消上传': 'Cancel upload',
  '上传中，请等待完成后再保存。': 'Upload in progress. Wait until it finishes before saving.',
  '请重试或移除失败项。继续保存需确认放弃失败项。': 'Retry or remove failed uploads. Saving now requires confirmation to discard them.',
  '保存后清空上传列表，正文中的引用会保留。未引用附件将在 7 天后回收。': 'Saving clears the upload list and keeps links in the note. Unreferenced files are removed after 7 days.',
  '已取消上传。未引用附件将在 7 天后回收。': 'Upload canceled. Unreferenced files are removed after 7 days.',
  '已移出列表，正文中的附件引用仍保留。未引用附件将在 7 天后回收。': 'Removed from the list. Links remain in the note. Unreferenced files are removed after 7 days.',
  '放弃所有上传失败的附件，只保存当前正文及其中的附件引用？': 'Discard all failed uploads and save only the current text and its attachment links?',
  '放弃草稿并取消上传？未引用附件将在 7 天后回收。': 'Discard the draft and cancel uploads? Unreferenced files are removed after 7 days.',
  '版本冲突，已保留本地草稿。': 'Version conflict. Your draft is safe here.',
  '请对比新版并在下方修改草稿，确认后再保存。': 'Compare the latest version and edit your draft below before confirming.',
  '保留草稿并刷新': 'Keep draft and refresh',
  '采用服务端新版': 'Use server version',
  '服务端新版 v{version}': 'Server version v{version}',
  '本地草稿（基于 v{version}）': 'Local draft (based on v{version})',
  '确认保存草稿': 'Confirm and save draft',
  '放弃本地草稿，采用服务端新版？未引用附件将在 7 天后回收。': 'Discard your draft and use the server version? Unreferenced files are removed after 7 days.',
  '确认用当前草稿替换服务端 v{version} 的正文？草稿中未保留的内容和附件引用将被移除。': 'Replace the text of server version v{version} with this draft? Any content and attachment links missing from the draft will be removed.',
  '列表外的编辑草稿': 'Draft outside the current list',
  '定位原卡片': 'Locate in list',
  '定位的便签': 'Located note',
  '取消定位': 'Dismiss',
  '清空草稿': 'Clear draft',
  '移除': 'Remove',
  '未命名': 'Unnamed',
  '网络错误': 'Network error',
  '复制正文': 'Copy note text',
}
