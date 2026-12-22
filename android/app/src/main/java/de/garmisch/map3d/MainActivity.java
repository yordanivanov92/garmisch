package de.garmisch.map3d;

import android.os.Bundle;
import android.view.View;
import android.view.Window;
import android.view.WindowManager;
import android.webkit.WebView;
import androidx.activity.EdgeToEdge;
import androidx.activity.OnBackPressedCallback;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import com.getcapacitor.BridgeActivity;

/**
 * The map, full screen: edge to edge with the system bars hidden (a swipe from the edge shows them
 * for a moment), the screen kept on while the app is in front, and a WebView that neither zooms
 * nor overscrolls. Back goes to the page first: it closes the sheet, panel or card that is
 * open (window.garmischBack returns true); otherwise Back does what it always does and leaves the map.
 */
public class MainActivity extends BridgeActivity {

    /** Asks the page to handle Back; evaluates to true only if it closed something. */
    private static final String ASK_PAGE =
        "(function(){try{return typeof window.garmischBack==='function'&&window.garmischBack()===true;}catch(e){return false;}})()";

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        EdgeToEdge.enable(this);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        hideSystemBars();

        WebView webView = bridge != null ? bridge.getWebView() : null;
        if (webView != null) {
            webView.setOverScrollMode(View.OVER_SCROLL_NEVER);
        }

        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                WebView view = bridge != null ? bridge.getWebView() : null;
                if (view == null) {
                    leave(this);
                    return;
                }
                view.evaluateJavascript(ASK_PAGE, (result) -> {
                    if (!"true".equals(result)) {
                        leave(this);
                    }
                });
            }
        });
    }

    /** Back as it was before the page was asked: with this callback out of the way, the system's own. */
    private void leave(OnBackPressedCallback callback) {
        callback.setEnabled(false);
        getOnBackPressedDispatcher().onBackPressed();
        callback.setEnabled(true);
    }

    @Override
    public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        // Dialogs, the recent-apps screen and the notification shade can bring the bars back.
        if (hasFocus) {
            hideSystemBars();
        }
    }

    private void hideSystemBars() {
        Window window = getWindow();
        WindowInsetsControllerCompat controller = WindowCompat.getInsetsController(window, window.getDecorView());
        controller.setSystemBarsBehavior(WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);
        controller.hide(WindowInsetsCompat.Type.systemBars());
    }
}
