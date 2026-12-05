package com.mize.notion

import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.Context
import android.content.Intent
import android.view.View
import android.widget.RemoteViews
import java.io.File
import org.json.JSONObject

class MizeTodayWidgetProvider : AppWidgetProvider() {
  override fun onUpdate(
    context: Context,
    appWidgetManager: AppWidgetManager,
    appWidgetIds: IntArray
  ) {
    for (widgetId in appWidgetIds) {
      updateWidget(context, appWidgetManager, widgetId)
    }
  }

  companion object {
    private val ROW_IDS = intArrayOf(
      R.id.widget_item_1,
      R.id.widget_item_2,
      R.id.widget_item_3,
      R.id.widget_item_4,
      R.id.widget_item_5
    )

    fun updateWidget(
      context: Context,
      appWidgetManager: AppWidgetManager,
      widgetId: Int
    ) {
      val views = RemoteViews(context.packageName, R.layout.widget_mize_today)
      val openIntent = Intent(context, MainActivity::class.java).apply {
        action = "com.mize.notion.OPEN_TODAY"
        flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP
      }
      val pending = PendingIntent.getActivity(
        context,
        widgetId,
        openIntent,
        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
      )
      views.setOnClickPendingIntent(R.id.widget_root, pending)

      val dataSnap = File(context.dataDir, ".mize/widget_today.json")
      val snapFile = if (dataSnap.isFile) dataSnap else File(context.filesDir, ".mize/widget_today.json")
      if (!snapFile.isFile) {
        views.setTextViewText(R.id.widget_header, "Việc hôm nay")
        views.setViewVisibility(R.id.widget_empty, View.VISIBLE)
        for (id in ROW_IDS) {
          views.setViewVisibility(id, View.GONE)
        }
        appWidgetManager.updateAppWidget(widgetId, views)
        return
      }

      try {
        val json = JSONObject(snapFile.readText(Charsets.UTF_8))
        val todayCount = json.optInt("todayCount", 0)
        val overdueCount = json.optInt("overdueCount", 0)
        val items = json.optJSONArray("items")
        val header = if (overdueCount > 0) {
          "Việc hôm nay · $todayCount (trễ $overdueCount)"
        } else {
          "Việc hôm nay · $todayCount"
        }
        views.setTextViewText(R.id.widget_header, header)

        val count = items?.length() ?: 0
        if (count == 0) {
          views.setViewVisibility(R.id.widget_empty, View.VISIBLE)
          for (id in ROW_IDS) {
            views.setViewVisibility(id, View.GONE)
          }
        } else {
          views.setViewVisibility(R.id.widget_empty, View.GONE)
          for (i in ROW_IDS.indices) {
            if (i < count && items != null) {
              val item = items.optJSONObject(i)
              val title = if (item != null && !item.isNull("title")) item.optString("title", "") else ""
              val time = if (item != null && !item.isNull("dueTime")) item.optString("dueTime", "") else ""
              val isOverdue = item?.optBoolean("isOverdue", false) ?: false
              val prefix = if (isOverdue) "! " else "• "
              val suffix = if (time.isNotBlank()) " ($time)" else ""
              views.setTextViewText(ROW_IDS[i], "$prefix$title$suffix")
              views.setViewVisibility(ROW_IDS[i], View.VISIBLE)
            } else {
              views.setViewVisibility(ROW_IDS[i], View.GONE)
            }
          }
        }
      } catch (_: Exception) {
        views.setTextViewText(R.id.widget_header, "Mize-Notion")
        views.setViewVisibility(R.id.widget_empty, View.VISIBLE)
        for (id in ROW_IDS) {
          views.setViewVisibility(id, View.GONE)
        }
      }

      appWidgetManager.updateAppWidget(widgetId, views)
    }
  }
}
