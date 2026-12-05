package com.mize.notion

import android.app.AlarmManager
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import org.json.JSONArray
import org.json.JSONObject

class MizeReminderReceiver : BroadcastReceiver() {
  data class AlarmRecord(
    val id: Int,
    val fireAtMillis: Long,
    val title: String,
    val body: String
  )

  override fun onReceive(context: Context, intent: Intent) {
    val action = intent.action ?: return
    val appCtx = context.applicationContext
    when (action) {
      ACTION_FIRE_REMINDER -> {
        val id = intent.getIntExtra(EXTRA_REMINDER_ID, 0)
        if (id <= 0) return
        val title = intent.getStringExtra(EXTRA_TITLE).orEmpty().ifBlank { "Mize — Nhắc hẹn" }
        val body = intent.getStringExtra(EXTRA_BODY).orEmpty().ifBlank { "Bạn có nhắc hẹn mới" }
        val claimed = synchronized(storeLock) {
          val map = loadStoredMapLocked(appCtx)
          if (map.remove(id) != null) {
            saveStoredMapLocked(appCtx, map)
            true
          } else {
            false
          }
        }
        if (claimed) {
          showReminderNotification(appCtx, id, title, body)
        }
      }
      Intent.ACTION_BOOT_COMPLETED,
      Intent.ACTION_MY_PACKAGE_REPLACED,
      AlarmManager.ACTION_SCHEDULE_EXACT_ALARM_PERMISSION_STATE_CHANGED -> {
        reschedulePersistedAlarms(appCtx)
      }
    }
  }

  companion object {
    const val ACTION_FIRE_REMINDER = "com.mize.notion.ACTION_FIRE_REMINDER"
    const val CHANNEL_ID = "mize_reminders"
    private const val PREFS_NAME = "mize_reminder_alarms_v1"
    private const val KEY_ALARMS_JSON = "alarms"
    private const val EXTRA_REMINDER_ID = "mize_reminder_id"
    private const val EXTRA_TITLE = "mize_reminder_title"
    private const val EXTRA_BODY = "mize_reminder_body"
    private const val EXTRA_TAP_NOTIFICATION_ID = "NotificationId"
    private val storeLock = Any()

    fun syncScheduledAlarms(
      context: Context,
      alarms: List<AlarmRecord>,
      forceReschedule: Boolean = false
    ) {
      val appCtx = context.applicationContext
      ensureNotificationChannel(appCtx)
      synchronized(storeLock) {
        val nowMs = System.currentTimeMillis()
        val desiredMap = LinkedHashMap<Int, AlarmRecord>()
        for (alarm in alarms) {
          if (alarm.id > 0 && alarm.fireAtMillis > nowMs) {
            desiredMap[alarm.id] = alarm
          }
        }
        val prevMap = loadStoredMapLocked(appCtx)
        for ((prevId, prevAlarm) in prevMap) {
          val nextAlarm = desiredMap[prevId]
          if (nextAlarm == null || nextAlarm.fireAtMillis != prevAlarm.fireAtMillis) {
            cancelAlarmIntent(appCtx, prevId)
          }
        }
        for ((id, alarm) in desiredMap) {
          if (forceReschedule || prevMap[id] != alarm) {
            cancelAlarmIntent(appCtx, id)
            scheduleAlarmIntent(appCtx, alarm)
          }
        }
        saveStoredMapLocked(appCtx, desiredMap)
      }
    }

    fun claimPendingAlarmForLiveDelivery(context: Context, id: Int): Boolean {
      if (id <= 0) return false
      val appCtx = context.applicationContext
      return synchronized(storeLock) {
        val map = loadStoredMapLocked(appCtx)
        if (map.remove(id) != null) {
          cancelAlarmIntent(appCtx, id)
          saveStoredMapLocked(appCtx, map)
          true
        } else {
          false
        }
      }
    }

    fun clearActiveNotifications(context: Context, ids: List<Int>) {
      val mgr = context.applicationContext.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
        ?: return
      for (id in ids) {
        if (id > 0) {
          mgr.cancel(id)
        }
      }
    }

    private fun reschedulePersistedAlarms(appCtx: Context) {
      ensureNotificationChannel(appCtx)
      val nowMs = System.currentTimeMillis()
      val missedToNotify = mutableListOf<AlarmRecord>()
      synchronized(storeLock) {
        val map = loadStoredMapLocked(appCtx)
        val iterator = map.entries.iterator()
        var dirty = false
        while (iterator.hasNext()) {
          val entry = iterator.next()
          if (entry.value.fireAtMillis <= nowMs) {
            missedToNotify.add(entry.value)
            iterator.remove()
            dirty = true
          } else {
            try {
              scheduleAlarmIntent(appCtx, entry.value)
            } catch (_: Exception) {
              // Isolate individual scheduling failures so remaining alarms still reschedule.
            }
          }
        }
        if (dirty) {
          saveStoredMapLocked(appCtx, map)
        }
      }
      for (rec in missedToNotify) {
        showReminderNotification(
          appCtx,
          rec.id,
          rec.title.ifBlank { "Mize — Nhắc hẹn" },
          rec.body.ifBlank { "Bạn có nhắc hẹn mới" }
        )
      }
    }

    private fun loadStoredMapLocked(appCtx: Context): MutableMap<Int, AlarmRecord> {
      val raw = appCtx
        .getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        .getString(KEY_ALARMS_JSON, "[]")
        ?: "[]"
      val out = LinkedHashMap<Int, AlarmRecord>()
      try {
        val arr = JSONArray(raw)
        for (i in 0 until arr.length()) {
          val obj = arr.optJSONObject(i) ?: continue
          val id = obj.optInt("id", 0)
          val fireAt = obj.optLong("fireAtMillis", 0L)
          val title = obj.optString("title", "")
          val body = obj.optString("body", "")
          if (id > 0 && fireAt > 0L) {
            out[id] = AlarmRecord(id, fireAt, title, body)
          }
        }
      } catch (_: Exception) {
        // Ignore corrupted alarm cache and rebuild on next sync.
      }
      return out
    }

    private fun saveStoredMapLocked(appCtx: Context, map: Map<Int, AlarmRecord>) {
      val arr = JSONArray()
      for (record in map.values) {
        val obj = JSONObject()
        obj.put("id", record.id)
        obj.put("fireAtMillis", record.fireAtMillis)
        obj.put("title", record.title)
        obj.put("body", record.body)
        arr.put(obj)
      }
      appCtx
        .getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        .edit()
        .putString(KEY_ALARMS_JSON, arr.toString())
        .commit()
    }

    private fun buildAlarmIntent(appCtx: Context, id: Int): Intent {
      return Intent(appCtx, MizeReminderReceiver::class.java).apply {
        action = ACTION_FIRE_REMINDER
        data = Uri.parse("mize-reminder://$id")
      }
    }

    private fun scheduleAlarmIntent(appCtx: Context, alarm: AlarmRecord) {
      val alarmMgr = appCtx.getSystemService(Context.ALARM_SERVICE) as? AlarmManager ?: return
      val fireIntent = buildAlarmIntent(appCtx, alarm.id).apply {
        putExtra(EXTRA_REMINDER_ID, alarm.id)
        putExtra(EXTRA_TITLE, alarm.title)
        putExtra(EXTRA_BODY, alarm.body)
      }
      val pi = PendingIntent.getBroadcast(
        appCtx,
        alarm.id,
        fireIntent,
        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
      )
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
        if (alarmMgr.canScheduleExactAlarms()) {
          try {
            alarmMgr.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, alarm.fireAtMillis, pi)
          } catch (_: SecurityException) {
            alarmMgr.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, alarm.fireAtMillis, pi)
          }
        } else {
          alarmMgr.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, alarm.fireAtMillis, pi)
        }
      } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
        alarmMgr.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, alarm.fireAtMillis, pi)
      } else {
        alarmMgr.setExact(AlarmManager.RTC_WAKEUP, alarm.fireAtMillis, pi)
      }
    }

    private fun cancelAlarmIntent(appCtx: Context, id: Int) {
      val alarmMgr = appCtx.getSystemService(Context.ALARM_SERVICE) as? AlarmManager ?: return
      val existing = PendingIntent.getBroadcast(
        appCtx,
        id,
        buildAlarmIntent(appCtx, id),
        PendingIntent.FLAG_NO_CREATE or PendingIntent.FLAG_IMMUTABLE
      ) ?: return
      alarmMgr.cancel(existing)
      existing.cancel()
    }

    private fun ensureNotificationChannel(appCtx: Context) {
      if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
      val mgr = appCtx.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
      if (mgr.getNotificationChannel(CHANNEL_ID) != null) return
      val channel = NotificationChannel(
        CHANNEL_ID,
        "Nhắc hẹn Mize",
        NotificationManager.IMPORTANCE_HIGH
      ).apply {
        description = "Nhắc hẹn công việc và ghi chú từ Mize"
        lockscreenVisibility = Notification.VISIBILITY_PRIVATE
      }
      mgr.createNotificationChannel(channel)
    }

    private fun showReminderNotification(appCtx: Context, id: Int, title: String, body: String) {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
        val granted = appCtx.checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS) ==
          PackageManager.PERMISSION_GRANTED
        if (!granted) return
      }
      ensureNotificationChannel(appCtx)
      val mgr = appCtx.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
      val openIntent = Intent(appCtx, MainActivity::class.java).apply {
        flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP
        putExtra(EXTRA_TAP_NOTIFICATION_ID, id)
      }
      val contentPi = PendingIntent.getActivity(
        appCtx,
        id,
        openIntent,
        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
      )
      val builder = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
        Notification.Builder(appCtx, CHANNEL_ID)
      } else {
        @Suppress("DEPRECATION")
        Notification.Builder(appCtx)
      }
      val notification = builder
        .setSmallIcon(R.drawable.ic_stat_mize)
        .setContentTitle(title)
        .setContentText(body)
        .setStyle(Notification.BigTextStyle().bigText(body))
        .setAutoCancel(true)
        .setContentIntent(contentPi)
        .build()
      mgr.notify(id, notification)
    }
  }
}
