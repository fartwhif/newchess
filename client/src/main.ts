import { Input } from './input';
import 'jquery';
import { Display } from './display';
import { Board, HIT_RESULT } from './board';
import { Matrix, ORIENTATION } from './matrix';
import { Defaults } from './defaults';
import { Promotion } from './promotion';
import { MainUtil } from './mainutil';
import { Automation } from './automation';
import { Util } from './util';
import { Pawn } from './pieces/pawn';

$(function () {
  (<any>document).jquery = $;
  const input = new Input();
  const display = new Display();
  const board = new Board();
  const defaults = new Defaults();
  const orientation = ORIENTATION.TOP;

  const promotion = new Promotion(input, display, board);
  const mainUtil = new MainUtil(input, display, board, promotion);
  const automation = new Automation(input, display, board, mainUtil, promotion);

  defaults.piece.subscribe((pieceData) => {
    input.wire(pieceData.coords);
    board.set(pieceData.coords, pieceData.type);
  });
  defaults.completed.subscribe(() => {
    board.reorient(orientation);
    board.state.itterate((wPiece) => {
      let coords = Util.NumericToCoords(wPiece.nCoords);
      display.setPiece(coords, wPiece.piece.type);
    });
    display.recolor(orientation);
  });

  input.handler.subscribe((coords) => {

    let hit = board.hitTest(coords);
    switch (hit) {
      case HIT_RESULT.SELECT:
        board.select(coords, true);
        display.select(coords, true);
        let selectedPiece = board.state.findOne(a => a.selected);
        display.setSelectedText(selectedPiece.coords + " " + selectedPiece.type);
        break;
      case HIT_RESULT.DESELECT:
        board.select(coords, false);
        //board.interrupt(display);
        display.select(coords, false);
        display.setSelectedText("");
        break;
      case HIT_RESULT.MOVE:
        mainUtil.move(
          coords,
          true
        ).subscribe((rrom) => {
          if (rrom.didMove) {
            display.setSelectedText("");
          }
          if (rrom.canMove && !rrom.didMove) {
            mainUtil.rf = true;
          } else {
            let piece = board.state.get(coords);
            if (piece instanceof Pawn) {
              piece.promotionTest(board);
              if (piece.promotion) {
                promotion.promote(
                  piece.coords,
                  piece.color,
                  false
                ).subscribe((code) => {
                  if (code == 1) {
                    mainUtil.rf = true;
                  }
                });
              }
            }
          }
        });
        break;
    }
  });

  //defaults.roll();
  // console.log(board.state.asOrientation(Matrix.Orientation.Top));
  // console.log(board.state.asOrientation(Matrix.Orientation.Bottom));
  // console.log(board.state.asOrientation(Matrix.Orientation.Left));
  // console.log(board.state.asOrientation(Matrix.Orientation.Right));

  $("#btnReset").click(() => {
    Util.wrReset().subscribe(() => { });
  });
  $("#btnAbout").click(() => {
    window.location.href = "./about.php";
  });

  $("#btnFullscreen").click(() => {
    display.toggleFullscreen();
  });

  defaults.blank();

  var refresh = () => {
    if (automation.automating && !mainUtil.rf) {
      setTimeout(refresh, 1000);
      return;
    }
    Util.wrCurrent().subscribe((curStageId) => {
      if (board.history[board.history.length - 1] != curStageId.data) {
        mainUtil.GetBoard().subscribe(() => {
          //itterate and test for promo
          let promoting = false;
          board.state.itterate((wPiece) => {
            if (!promoting && wPiece.piece instanceof Pawn) {
              // piece.promotionTest(self.board);
              if (wPiece.piece.promotion) {
                promoting = true;
                promotion.pickCancel();
                promotion.promote(
                  wPiece.piece.coords,
                  wPiece.piece.color,
                  false
                ).subscribe((code) => {
                  // setTimeout(refresh, 1000);
                });
              }
            }
          });
          setTimeout(refresh, 1000);
          // if (!promoting) {
          //   setTimeout(refresh, 1000);
          // }
        });
      } else {
        setTimeout(refresh, 1000);
      }
    });
  };
  setTimeout(refresh, 50);
  $("#btnAuto").click(() => {
    automation.automating = true;
    setTimeout(automation.automate, 100);
  });
  $("#btnDev1").click(() => {
    promotion.pick(
      "white",
      false
    ).subscribe((pickResult) => {
      if (pickResult.code == 2) {
        console.log("pick cancelled");
      } else if (pickResult.code == 0) {
        console.log("you picked a " + pickResult.type);
      }
    });
  });
});