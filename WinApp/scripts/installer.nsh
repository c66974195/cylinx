; ============================================================================
; 自定义 NSIS 片段（由 package.json 的 nsis.include 引入）
;
; ⚠️ 关键坑：本文件由 electron-builder 插入到生成脚本的【最前面】
;    （computeFinalScript = header + originalScript，header 先包含本文件），
;    而 ${APP_EXECUTABLE_FILENAME} / ${SHORTCUT_NAME} / ${APP_ID} 等变量是在
;    后面的 common.nsh / multiUser.nsh 里才 !define 的。
;    因此本文件里【不能使用这些 ${...} 变量】——预处理时它们尚未定义，
;    会被展开成空字符串，导致快捷方式「目标 / 起始位置」为空（历史 bug）。
;    这里统一改用字面量（产品名固定 Cylinx）。
;
; 作用：
;   1) 无条件清掉各上下文残留的旧快捷方式（含早期 Public 上下文的空 target lnk）；
;   2) 按当前安装上下文重建，目标明确为 $INSTDIR\Cylinx.exe。
; ============================================================================

!macro customInstall
  # --- 第一步：双上下文清理任何残留旧快捷方式 ---
  SetShellVarContext current
  Delete "$DESKTOP\Cylinx.lnk"
  Delete "$SMPROGRAMS\Cylinx.lnk"
  SetShellVarContext all
  Delete "$DESKTOP\Cylinx.lnk"
  Delete "$SMPROGRAMS\Cylinx.lnk"

  # --- 第二步：按当前实际安装上下文重建 ---
  ${If} $installMode == "all"
    SetShellVarContext all
  ${Else}
    SetShellVarContext current
  ${EndIf}

  # 目标与图标都指向安装目录下的 Cylinx.exe（字面量，不依赖预处理变量）
  CreateShortCut "$DESKTOP\Cylinx.lnk" "$INSTDIR\Cylinx.exe" "" "$INSTDIR\Cylinx.exe" 0
  CreateShortCut "$SMPROGRAMS\Cylinx.lnk" "$INSTDIR\Cylinx.exe" "" "$INSTDIR\Cylinx.exe" 0
!macroend

; 卸载时同样双上下文清理，避免残留孤立 lnk
!macro customUnInstall
  SetShellVarContext current
  Delete "$DESKTOP\Cylinx.lnk"
  Delete "$SMPROGRAMS\Cylinx.lnk"
  SetShellVarContext all
  Delete "$DESKTOP\Cylinx.lnk"
  Delete "$SMPROGRAMS\Cylinx.lnk"
!macroend
