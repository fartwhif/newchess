import { Board } from "./board";
import { Display } from "./display";
import { Input } from "./input";
import { MainUtil } from "./mainutil";
import { Piece } from "./piece";
import { Blank } from "./pieces/blank";
import { Pawn } from "./pieces/pawn";
import { Promotion } from "./promotion";
import { Util } from "./util";

export class Automation {
  input: Input;
  display: Display;
  board: Board;
  auto_c: string;
  automating: boolean;
  mainUtil: MainUtil;
  promotion: Promotion;

  constructor(input: Input, display: Display, board: Board, mainUtil: MainUtil, promotion: Promotion) {
    this.input = input;
    this.display = display;
    this.board = board;
    this.auto_c = "black";
    this.automating = false;
    this.mainUtil = mainUtil;
    this.promotion = promotion;
  }
  automate = () => {
    if (this.auto_c == "black") {
      this.auto_c = "white";
    } else {
      this.auto_c = "black";
    }
    var selFrom: Piece[] = [];
    this.board.state.itterate((wPiece) => {
      if (wPiece.piece instanceof Blank) {
        return;
      }
      if (wPiece.piece.color != this.auto_c) {
        return;
      }
      if (wPiece.piece instanceof Pawn) {
        if (wPiece.piece.promotion) {
          this.promotion.promote(
            wPiece.piece.coords,
            wPiece.piece.color,
            true
          ).subscribe((code) => {
            if (code == 1) {
              this.mainUtil.rf = true;
            }
          });
          return;
        }
        if (wPiece.piece.isGuarded(this.board)) {
          return;
        }
      }
      selFrom.push(wPiece.piece);
    });
    if (selFrom.length > 0) {
      var foundMove = false;
      var _coords: string | null = null;
      var _piece: Piece | null = null;
      while (!foundMove) {
        var i = Util.getRandomInt2(0, selFrom.length - 1);
        _piece = selFrom[i];
        this.board.interrupt(this.display);
        this.board.select(_piece.coords, true);
        this.display.select(_piece.coords, true);
        _coords =
          Display.columns[Util.getRandomInt2(0, 8 - 1)] +
          Util.getRandomInt2(1, 9 - 1);
        if (this.mainUtil.canMove(_coords)) {
          foundMove = true;
        }
      }
      var coords: string = _coords ?? "";
      this.board.target_(coords, true);
      this.mainUtil.move(
        coords,
        false
      ).subscribe((rrom) => {
        if (rrom.didMove) {
          // auto-promote for pawns
          var piece = this.board.state.get(coords);
          //if (piece instanceof Pawn) {
          if (piece.constructor.name == "Pawn") {
            var pawn = <Pawn><any>piece;
            pawn.promotionTest(this.board);
            if (pawn.promotion) {
              this.promotion.promote(
                coords,
                piece.color,
                true
              ).subscribe((code) => {
                if (code == 0) {
                  setTimeout(this.automate, 200);
                }
              });
            } else {
              setTimeout(this.automate, 200);
            }
          } else {
            setTimeout(this.automate, 200);
          }
        } else {
          this.mainUtil.rf = true;
        }
      });
    } else {
      console.log(Util.otherColor(this.auto_c) + " won!");
      Util.wrReset().subscribe(() => {
        setTimeout(this.automate, 4000);
        this.mainUtil.rf = true;
      });
    }
  };
}